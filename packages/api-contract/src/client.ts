/// <reference lib="dom" />
/**
 * RFC-0006 — typed Hono client factory.
 *
 * Wraps runtime `hc<...>(baseUrl)` calls from `hono/client` with the
 * request-init plumbing the web app needs (auth header / pluggable
 * fetch). There is no single unified type describing the whole Hono
 * route surface — see "Phase 6" below for why one was tried and
 * abandoned. The real surface is the seven per-chain types exported
 * below (`AppAuthMeUserChain` etc.), and `CrowiApiClient` — their
 * intersection — is the public client type every consumer should
 * import. `createClient(...)` is the one function every consumer
 * should call to obtain one.
 *
 * **Client-type placement decision (Phase 3 build-order smoke test,
 * see `docs/migrations/0006-hono-context.md` §11 & §14)**:
 *
 * - **Option 1** (`@crowi/api-contract` imports the chain types from
 *   `@crowi/api/hono`) **failed** the smoke test — `pnpm --filter
 *   @crowi/api-contract build` runs before `@crowi/api`'s `dist/` is
 *   emitted (workspace dep graph: `@crowi/api -> @crowi/api-contract`,
 *   not the reverse), so the dts compile cannot resolve
 *   `@crowi/api/hono`.
 *
 * - **Option 2 adopted**: `@crowi/api-contract` is the single source of
 *   truth for the client type. It builds a no-op Hono chain that
 *   mirrors the real route surface (every `createRoute(...)` exported
 *   by the contracts) and exports `CrowiApiClient` as an intersection
 *   of every sub-chain's `hc<...>` return type. The real `@crowi/api`
 *   handler chain produces the same shape because both sides consume
 *   the same `createRoute` definitions, so the client is type-safe
 *   against the real server.
 *
 * If the route-definition <-> handler-implementation match ever drifts
 * (e.g. a contract is registered here but never wired in `@crowi/api`),
 * runtime requests will 404 — covered by integration tests in
 * `packages/api/src/hono/handlers/*.test.ts`.
 *
 * **Phase 6 — TS2589 escape hatch removal**:
 *
 * Phase 4 Batch 9 hit TypeScript error 2589 ("type instantiation
 * excessively deep") when the contract chain reached 90+ chained
 * `.openapi(...)` calls; the previous workaround flattened the four
 * sub-chains into one via `.route('/', sub)` calls and surfaced a
 * single `AppType = typeof contractApp` alias, which still tripped
 * 2589 in downstream `hc<AppType>(...)` consumers. That commit reached
 * for `@ts-expect-error` on the `hc<AppType>(baseUrl)` call and
 * exported `CrowiApiClient = any`, which forced four frontend hooks to
 * cast `response.json() as <Schema>`.
 *
 * The fix in this file:
 *
 * 1. The route surface is partitioned into seven independent
 *    `OpenAPIHono` chains, each holding ≤ ~22 `.openapi(...)` calls so
 *    no single chain exceeds TS's instantiation-depth ceiling on its
 *    own.
 * 2. `CrowiApiClient` is declared as the **intersection** of every
 *    chain's `hc<...>` return type. There is deliberately no single
 *    alias naming "the whole app" — an earlier revision exported one
 *    (`AppType`, aliasing just the first chain) but nothing in this
 *    repo actually needed it as a generic parameter, and the name
 *    invited callers to assume it covered every route when it covered
 *    only ~30 of ~130. `hc<T>` from `hono/client` constrains `T` to
 *    `Hono<any, any, any>`, which an intersection of multiple
 *    `OpenAPIHono` chains satisfies (each summand is a Hono), and the
 *    inferred `Client<T, Prefix>` propagates each chain's routes
 *    through `UnionToIntersection<Client<...>>` in the upstream hc
 *    declaration.
 * 3. The chains are **not** merged via `.route('/', sub)`; that call
 *    is what caused the type to flatten and explode in the previous
 *    layout. Merging is only useful when the runtime needs a single
 *    `app.fetch` entry-point, which is not the case here (the runtime
 *    is `@crowi/api`'s real handler chain — these stubs never execute).
 */
import { OpenAPIHono } from '@hono/zod-openapi';
import { hc } from 'hono/client';
import type { z } from 'zod';
import { accessChangeApprovalRoutes } from './contracts/access-change-approval';
import { accessChangePlanRoutes } from './contracts/access-change-plans';
import { accessChangeRestoreRoutes } from './contracts/access-change-restore';
import { accessRoleRoutes } from './contracts/access-roles';
import { accessTokenRoutes } from './contracts/access-token';
import { activationRoutes } from './contracts/activation';
import { adminAccessRoutes } from './contracts/admin/access';
import { adminAiIntegrationsRoutes } from './contracts/admin/ai-integrations';
import { adminAppRoutes } from './contracts/admin/app';
import { adminArtifactRoutes } from './contracts/admin/artifact';
import { adminAuthProvidersRoutes } from './contracts/admin/auth-providers';
import { adminAuthTestSignInRoutes } from './contracts/admin/auth-test-sign-in';
import { adminFeedRoutes } from './contracts/admin/feed';
import { adminMailRoutes } from './contracts/admin/mail';
import { adminPageDeletionRoutes } from './contracts/admin/page-deletion';
import { adminPasswordSignInRoutes } from './contracts/admin/password-sign-in';
import { adminPluginsRoutes } from './contracts/admin/plugins';
import { adminRolesRoutes } from './contracts/admin/roles';
import { adminSearchRoutes } from './contracts/admin/search';
import { adminSearchMissRoutes } from './contracts/admin/search-misses';
import { adminSecurityRoutes } from './contracts/admin/security';
import { adminStorageRoutes } from './contracts/admin/storage';
import { adminUsersRoutes } from './contracts/admin/users';
import { adminWikiGuidelinesRoutes } from './contracts/admin/wiki-guidelines';
import { adminCryptoRoutes } from './contracts/admin-crypto';
import { appRoutes } from './contracts/app';
import { artifactRoutes } from './contracts/artifact';
import { attachmentRoutes } from './contracts/attachment';
import { autocompleteRoutes } from './contracts/autocomplete';
import { backlinkRoutes } from './contracts/backlink';
import { bookmarkRoutes } from './contracts/bookmark';
import { commentRoutes } from './contracts/comment';
import { draftRoutes } from './contracts/draft';
import { emailChangeRoutes } from './contracts/email-change';
import { federatedAuthRoutes } from './contracts/federated-auth';
import { federatedRegistrationRoutes } from './contracts/federated-registration';
import { feedRoutes } from './contracts/feed';
import { feedNotificationRoutes } from './contracts/feed-notification';
import { feedSlackRoutes } from './contracts/feed-slack';
import { installerRoutes } from './contracts/installer';
import { inviteAcceptRoutes } from './contracts/invite-accept';
import { mcpConnectionRoutes } from './contracts/mcp-connection';
import { meRoutes } from './contracts/me';
import { meTwoFactorRoutes } from './contracts/me-two-factor';
import { notificationRoutes } from './contracts/notification';
import { oauthRoutes } from './contracts/oauth';
import { oauthSessionRoutes } from './contracts/oauth-session';
import { batchMoveRoutes, pageRoutes } from './contracts/page';
import { pageReadRoutes } from './contracts/page-read';
import { pageAccessRoutes } from './contracts/page-access';
import { pageCollabRoutes } from './contracts/page-collab';
import { getPageHistoryRoute } from './contracts/page-history';
import { pagePreviewRoutes } from './contracts/page-preview';
import { passkeyRoutes } from './contracts/passkeys';
import { passwordResetRoutes } from './contracts/password-reset';
import { presenceRoutes } from './contracts/presence';
import { revisionRoutes } from './contracts/revision';
import { searchRoutes } from './contracts/search';
import { selfAccessRoutes } from './contracts/self-access';
import { tokenAuthRoutes } from './contracts/token-auth';
import { twoFactorRoutes } from './contracts/two-factor';
import { userRoutes } from './contracts/user';
import { wikiGuidelinesRoutes } from './contracts/wiki-guidelines';
import type { AccessTokenSchema, CreateAccessTokenResponseSchema, ListAccessTokensResponseSchema } from './schemas/access-token';
import type { GetAppSettingsResponseSchema, UpdateAppSettingsResponseSchema } from './schemas/admin/app';
import type { GetArtifactSettingsResponseSchema } from './schemas/admin/artifact';
import type { GetMailSettingsResponseSchema, SendTestMailResponseSchema, UpdateMailSettingsResponseSchema } from './schemas/admin/mail';
import type { PasswordSignInStatusResponse } from './schemas/admin/password-sign-in';
import type {
  ClearRenderCacheResponseSchema,
  ConfigReadinessResponseSchema,
  ListPluginsResponseSchema,
  PluginConfigResponseSchema,
  UpdatePluginConfigResponseSchema,
} from './schemas/admin/plugins';
import type { GetSearchStatusResponseSchema } from './schemas/admin/search';
import type { AdminSearchMissQueryList, AdminSearchMissSettings, DeleteAdminSearchMissQueriesResponse } from './schemas/admin/search-misses';
import type { GetSecuritySettingsResponseSchema, TwoFactorRequirementResponseSchema, UpdateSecuritySettingsResponseSchema } from './schemas/admin/security';
import type { GetStorageStatusResponseSchema } from './schemas/admin/storage';
import type {
  AdminUserMutationResponseSchema,
  DeleteAdminUserResponseSchema,
  InviteUsersResponseSchema,
  ListAdminUsersResponseSchema,
  PendingUsersCountResponseSchema,
  ResetPasswordResponseSchema,
  ResetTwoFactorResponseSchema,
  SearchAdminUsersByEmailResponseSchema,
  UnlinkUserIdentityResponseSchema,
} from './schemas/admin/users';
import type { CryptoStatusResponseSchema, ReencryptResponseSchema } from './schemas/admin-crypto';
import type { AppInfoResponseSchema } from './schemas/app';
import type { MintArtifactUrlResponseSchema } from './schemas/artifact';
import type {
  AddAttachmentResponseSchema,
  AttachmentMetaSchema,
  AttachmentUsageResponseSchema,
  BeginAttachmentUploadResponseSchema,
  ListAttachmentsResponseSchema,
  PutAttachmentUploadResponseSchema,
  RemoveAttachmentResponseSchema,
  UploadAttachmentResponseSchema,
  UploadPolicyResponseSchema,
} from './schemas/attachment';
import type { TokenAuthResponseSchema } from './schemas/auth';
import type { AutocompleteResponseSchema } from './schemas/autocomplete';
import type { GetBacklinksResponseSchema } from './schemas/backlink';
import type { BookmarkResponseSchema, GetBookmarkResponseSchema, ListMyBookmarksResponseSchema, RemoveBookmarkResponseSchema } from './schemas/bookmark';
import type { WsTokenResponseSchema } from './schemas/collab';
import type { AddCommentResponseSchema, DeleteCommentResponseSchema, ListCommentsResponseSchema } from './schemas/comment';
import type { CreateDraftResponseSchema, ListDraftsResponseSchema } from './schemas/draft';
import type { ProviderListResponseSchema } from './schemas/federated-auth';
import type { FederatedRegistrationSnapshotSchema } from './schemas/federated-registration';
import type { CreateAdminResponseSchema, InstallerStatusResponseSchema } from './schemas/installer';
import type { McpConnectionResponseSchema } from './schemas/mcp-connection';
import type {
  PasswordUpdateSuccessSchema,
  PictureUploadResponseSchema,
  RecentlyViewedPagesResponseSchema,
  SuccessResponseSchema,
  UserProfileResponseSchema,
} from './schemas/me';
import type {
  ListNotificationsResponseSchema,
  MarkAllAsReadResponseSchema,
  NotificationStatusResponseSchema,
  NotificationsTokenResponseSchema,
  OpenNotificationResponseSchema,
} from './schemas/notification';
import type {
  AuthorizeContextResponseSchema,
  AuthorizeResponseSchema,
  DeviceAuthorizeResponseSchema,
  DeviceInfoResponseSchema,
  DeviceVerifyResponseSchema,
  DiscoveryResponseSchema,
  ProtectedResourceMetadataSchema,
  RevokeResponseSchema,
  TokenResponseSchema,
} from './schemas/oauth-endpoints';
import type { ListOAuthSessionsResponseSchema, OAuthSessionSchema } from './schemas/oauth-session';
import type {
  GetPageResponseSchema,
  ListPageChildrenResponseSchema,
  ListPagesResponseSchema,
  MovePreview,
  PageSchema,
  SeenUsersResponseSchema,
  WatchStatusResponseSchema,
} from './schemas/page';
import type { PageHistoryResponseSchema } from './schemas/page-history';
import type { PreviewPageResponseSchema } from './schemas/page-preview';
import type { LikersResponseSchema, PresenceTokenResponseSchema } from './schemas/presence';
import type { PageChangeViewResponse } from './schemas/page-change-view';
import type { GetRevisionResponseSchema, GetRevisionsResponseSchema, ListRevisionsResponseSchema } from './schemas/revision';
import type { SearchPagesResponseSchema } from './schemas/search';
import type { ListUsersResponseSchema, UserBookmarksResponseSchema, UserPageResponseSchema, UserPagesResponseSchema } from './schemas/user';
import type { WikiGuidelinesResponseSchema } from './schemas/wiki-guidelines';

type AppInfoResponse = z.infer<typeof AppInfoResponseSchema>;
type InstallerStatusResponse = z.infer<typeof InstallerStatusResponseSchema>;
type CreateAdminResponse = z.infer<typeof CreateAdminResponseSchema>;
type TokenAuthResponse = z.infer<typeof TokenAuthResponseSchema>;
type ProviderListResponse = z.infer<typeof ProviderListResponseSchema>;
type FederatedRegistrationSnapshotResponse = z.infer<typeof FederatedRegistrationSnapshotSchema>;
type UserProfileResponse = z.infer<typeof UserProfileResponseSchema>;
type PictureUploadResponse = z.infer<typeof PictureUploadResponseSchema>;
type SuccessResponse = z.infer<typeof SuccessResponseSchema>;
type PasswordUpdateSuccess = z.infer<typeof PasswordUpdateSuccessSchema>;
type AccessToken = z.infer<typeof AccessTokenSchema>;
type ListAccessTokensResponse = z.infer<typeof ListAccessTokensResponseSchema>;
type CreateAccessTokenResponse = z.infer<typeof CreateAccessTokenResponseSchema>;
type OAuthSession = z.infer<typeof OAuthSessionSchema>;
type ListOAuthSessionsResponse = z.infer<typeof ListOAuthSessionsResponseSchema>;
type McpConnectionResponse = z.infer<typeof McpConnectionResponseSchema>;
type AuthorizeContextResponse = z.infer<typeof AuthorizeContextResponseSchema>;
type AuthorizeResponse = z.infer<typeof AuthorizeResponseSchema>;
type TokenResponse = z.infer<typeof TokenResponseSchema>;
type RevokeResponse = z.infer<typeof RevokeResponseSchema>;
type DiscoveryResponse = z.infer<typeof DiscoveryResponseSchema>;
type ProtectedResourceMetadata = z.infer<typeof ProtectedResourceMetadataSchema>;
type DeviceAuthorizeResponse = z.infer<typeof DeviceAuthorizeResponseSchema>;
type DeviceInfoResponse = z.infer<typeof DeviceInfoResponseSchema>;
type DeviceVerifyResponse = z.infer<typeof DeviceVerifyResponseSchema>;
type RecentlyViewedPagesResponse = z.infer<typeof RecentlyViewedPagesResponseSchema>;
type UserPageResponse = z.infer<typeof UserPageResponseSchema>;
type UserBookmarksResponse = z.infer<typeof UserBookmarksResponseSchema>;
type UserPagesResponse = z.infer<typeof UserPagesResponseSchema>;
type ListUsersResponse = z.infer<typeof ListUsersResponseSchema>;
type BookmarkResponse = z.infer<typeof BookmarkResponseSchema>;
type GetBookmarkResponse = z.infer<typeof GetBookmarkResponseSchema>;
type ListMyBookmarksResponse = z.infer<typeof ListMyBookmarksResponseSchema>;
type RemoveBookmarkResponse = z.infer<typeof RemoveBookmarkResponseSchema>;
type GetBacklinksResponse = z.infer<typeof GetBacklinksResponseSchema>;
type WikiGuidelinesResponse = z.infer<typeof WikiGuidelinesResponseSchema>;
type ListCommentsResponse = z.infer<typeof ListCommentsResponseSchema>;
type AddCommentResponse = z.infer<typeof AddCommentResponseSchema>;
type DeleteCommentResponse = z.infer<typeof DeleteCommentResponseSchema>;
type ListRevisionsResponse = z.infer<typeof ListRevisionsResponseSchema>;
type PageHistoryResponse = z.infer<typeof PageHistoryResponseSchema>;
type GetRevisionResponse = z.infer<typeof GetRevisionResponseSchema>;
type GetRevisionsResponse = z.infer<typeof GetRevisionsResponseSchema>;
type SearchPagesResponse = z.infer<typeof SearchPagesResponseSchema>;
type CryptoStatusResponse = z.infer<typeof CryptoStatusResponseSchema>;
type ReencryptResponse = z.infer<typeof ReencryptResponseSchema>;
type ListNotificationsResponse = z.infer<typeof ListNotificationsResponseSchema>;
type MarkAllAsReadResponse = z.infer<typeof MarkAllAsReadResponseSchema>;
type NotificationStatusResponse = z.infer<typeof NotificationStatusResponseSchema>;
type NotificationsTokenResponse = z.infer<typeof NotificationsTokenResponseSchema>;
type OpenNotificationResponse = z.infer<typeof OpenNotificationResponseSchema>;
type Page = z.infer<typeof PageSchema>;
type GetPageResponse = z.infer<typeof GetPageResponseSchema>;
type ListPagesResponse = z.infer<typeof ListPagesResponseSchema>;
type ListPageChildrenResponse = z.infer<typeof ListPageChildrenResponseSchema>;
type SeenUsersResponse = z.infer<typeof SeenUsersResponseSchema>;
type WatchStatusResponse = z.infer<typeof WatchStatusResponseSchema>;
type PreviewPageResponse = z.infer<typeof PreviewPageResponseSchema>;
type MintArtifactUrlResponse = z.infer<typeof MintArtifactUrlResponseSchema>;
type WsTokenResponse = z.infer<typeof WsTokenResponseSchema>;
type PresenceTokenResponse = z.infer<typeof PresenceTokenResponseSchema>;
type LikersResponse = z.infer<typeof LikersResponseSchema>;
type CreateDraftResponse = z.infer<typeof CreateDraftResponseSchema>;
type ListDraftsResponse = z.infer<typeof ListDraftsResponseSchema>;
type AutocompleteResponse = z.infer<typeof AutocompleteResponseSchema>;
type ListAttachmentsResponse = z.infer<typeof ListAttachmentsResponseSchema>;
type AddAttachmentResponse = z.infer<typeof AddAttachmentResponseSchema>;
type AttachmentUsageResponse = z.infer<typeof AttachmentUsageResponseSchema>;
type AttachmentMeta = z.infer<typeof AttachmentMetaSchema>;
type UploadAttachmentResponse = z.infer<typeof UploadAttachmentResponseSchema>;
type RemoveAttachmentResponse = z.infer<typeof RemoveAttachmentResponseSchema>;
type UploadPolicyResponse = z.infer<typeof UploadPolicyResponseSchema>;
type BeginAttachmentUploadResponse = z.infer<typeof BeginAttachmentUploadResponseSchema>;
type PutAttachmentUploadResponse = z.infer<typeof PutAttachmentUploadResponseSchema>;
// admin sub-contract response types
type GetAppSettingsResponse = z.infer<typeof GetAppSettingsResponseSchema>;
type UpdateAppSettingsResponse = z.infer<typeof UpdateAppSettingsResponseSchema>;
type GetSecuritySettingsResponse = z.infer<typeof GetSecuritySettingsResponseSchema>;
type TwoFactorRequirementResponse = z.infer<typeof TwoFactorRequirementResponseSchema>;
type GetArtifactSettingsResponse = z.infer<typeof GetArtifactSettingsResponseSchema>;
type UpdateSecuritySettingsResponse = z.infer<typeof UpdateSecuritySettingsResponseSchema>;
type GetMailSettingsResponse = z.infer<typeof GetMailSettingsResponseSchema>;
type UpdateMailSettingsResponse = z.infer<typeof UpdateMailSettingsResponseSchema>;
type SendTestMailResponse = z.infer<typeof SendTestMailResponseSchema>;
type GetStorageStatusResponse = z.infer<typeof GetStorageStatusResponseSchema>;
type GetSearchStatusResponse = z.infer<typeof GetSearchStatusResponseSchema>;
type ListAdminUsersResponse = z.infer<typeof ListAdminUsersResponseSchema>;
type SearchAdminUsersByEmailResponse = z.infer<typeof SearchAdminUsersByEmailResponseSchema>;
type InviteUsersResponse = z.infer<typeof InviteUsersResponseSchema>;
type AdminUserMutationResponse = z.infer<typeof AdminUserMutationResponseSchema>;
type ResetPasswordResponse = z.infer<typeof ResetPasswordResponseSchema>;
type ResetTwoFactorResponse = z.infer<typeof ResetTwoFactorResponseSchema>;
type UnlinkUserIdentityResponse = z.infer<typeof UnlinkUserIdentityResponseSchema>;
type DeleteAdminUserResponse = z.infer<typeof DeleteAdminUserResponseSchema>;
type PendingUsersCountResponse = z.infer<typeof PendingUsersCountResponseSchema>;
type ListPluginsResponse = z.infer<typeof ListPluginsResponseSchema>;
type PluginConfigResponse = z.infer<typeof PluginConfigResponseSchema>;
type UpdatePluginConfigResponse = z.infer<typeof UpdatePluginConfigResponseSchema>;
type ConfigReadinessResponse = z.infer<typeof ConfigReadinessResponseSchema>;
type ClearRenderCacheResponse = z.infer<typeof ClearRenderCacheResponseSchema>;

/**
 * Spec-only Hono chain mirroring the route surface every consumer must
 * be able to talk to. The handlers below never execute at runtime —
 * `@crowi/api` registers the real handlers — so they return schema-
 * conforming stub bodies purely to thread the response type through
 * `OpenAPIHono`'s per-route type accumulator. Phase 4 commits extend
 * this chain one resource at a time so `CrowiApiClient` stays in
 * lock-step with the real `@crowi/api` chain.
 *
 * Stub bodies use the success status only (200 / 201); the error arms
 * are part of the route's `responses` map and `hc`'s type inference
 * picks them up automatically.
 */
const stubUser = {
  id: '',
  username: '',
  email: '',
  name: '',
  admin: false,
} as const;

const stubTokens: TokenAuthResponse = {
  accessToken: '',
  refreshToken: '',
  expiresIn: 0,
  user: stubUser,
};

const stubProviderList: ProviderListResponse = { providers: [] };
const stubFederatedRegistrationSnapshot: FederatedRegistrationSnapshotResponse = {
  email: 'stub@example.com',
  provider: '',
  providerLabel: '',
  approvalPending: false,
};

const stubProfile: UserProfileResponse = {
  id: '',
  username: '',
  name: '',
  email: 'stub@example.com',
  lang: 'en',
  theme: 'system',
  image: null,
  hasPassword: false,
  createdAt: '',
  federated: false,
};

const stubAccessToken: AccessToken = {
  id: '',
  name: '',
  scopes: [],
  expiresAt: null,
  lastUsedAt: null,
  createdAt: '',
};

const stubCreateAccessToken: CreateAccessTokenResponse = { ...stubAccessToken, token: '' };

// OAuth endpoint stubs (RFC-0010 Phase 3).
const stubAuthorizeContext: AuthorizeContextResponse = {
  context: '',
  expiresAt: '',
  client: { clientId: '', name: '', metadataHost: null, external: false, trusted: false },
  redirectTarget: '',
  resource: null,
  account: { name: '', username: '' },
  scopes: [],
  scopeChoice: null,
};
const stubAuthorize: AuthorizeResponse = { redirectUri: '' };
const stubToken: TokenResponse = {
  access_token: '',
  token_type: 'Bearer',
  expires_in: 0,
  refresh_token: '',
  scope: '',
};
const stubRevoke: RevokeResponse = {};
const stubDiscovery: DiscoveryResponse = {
  issuer: '',
  authorization_endpoint: '',
  token_endpoint: '',
  revocation_endpoint: '',
  scopes_supported: [],
  response_types_supported: [],
  grant_types_supported: [],
  code_challenge_methods_supported: [],
  token_endpoint_auth_methods_supported: [],
  authorization_response_iss_parameter_supported: false,
};
const stubProtectedResourceMetadata: ProtectedResourceMetadata = {
  resource: '',
  authorization_servers: [],
  scopes_supported: [],
  bearer_methods_supported: [],
  resource_name: '',
};
// OAuth device-grant stubs (RFC-0010 Phase 4 / RFC 8628).
const stubDeviceAuthorize: DeviceAuthorizeResponse = {
  device_code: '',
  user_code: '',
  verification_uri: '',
  verification_uri_complete: '',
  expires_in: 0,
  interval: 0,
};
const stubDeviceInfo: DeviceInfoResponse = { client_id: '', scopes: [] };
const stubDeviceVerify: DeviceVerifyResponse = { status: 'approved' };

const stubUserPublic = {
  _id: '',
  id: '',
  username: '',
  name: '',
  email: 'stub@example.com',
  image: null,
  introduction: '',
  createdAt: '',
  admin: false,
} as const;

const stubUserPage: UserPageResponse = {
  user: stubUserPublic,
  createdPagesCount: 0,
  bookmarksCount: 0,
  likesCount: 0,
  commentsCount: 0,
};

const stubPager = { prev: null, next: null, offset: 0 } as const;

const stubUserBookmarks: UserBookmarksResponse = {
  bookmarks: [],
  pager: stubPager,
  total: 0,
};

const stubUserPages: UserPagesResponse = {
  pages: [],
  pager: stubPager,
  total: 0,
};

const stubListUsers: ListUsersResponse = {
  users: [],
  pager: stubPager,
  total: 0,
};

const stubBookmarkResponse: BookmarkResponse = { bookmark: null };
// feature-page-relations-collections D-2 — `getBookmarkRoute` has its own
// response schema now (`bookmark.page` is a bare id string, never
// populated); `addBookmarkRoute` uses `stubBookmarkResponse` above, whose
// `bookmark.page` is a body-less list row.
const stubGetBookmarkResponse: GetBookmarkResponse = { bookmark: null };
const stubListMyBookmarks: ListMyBookmarksResponse = { bookmarks: [], pager: stubPager, total: 0 };
const stubRemoveBookmark: RemoveBookmarkResponse = { ok: true };
const stubWikiGuidelines: WikiGuidelinesResponse = { guidelines: '', source: 'default' };
const stubBacklinks: GetBacklinksResponse = { backlinks: [], hasNext: false };
const stubListComments: ListCommentsResponse = { comments: [] };
const stubComment = {
  _id: '',
  page: '',
  creator: null,
  revision: '',
  comment: '',
  commentPosition: -1,
  createdAt: '',
};
const stubAddComment: AddCommentResponse = { comment: stubComment, newlyWatching: false };
const stubDeleteComment: DeleteCommentResponse = { ok: true };
const stubListRevisions: ListRevisionsResponse = { revisions: [], pager: stubPager };
const stubPageHistory: PageHistoryResponse = { entries: [], nextCursor: null, tracking: { state: 'untracked' } };
const stubRevision = {
  _id: '',
  path: '',
  body: '',
  format: 'markdown',
  author: null,
  createdAt: '',
  contentType: 'markdown' as const,
};
const stubGetRevision: GetRevisionResponse = { revision: stubRevision };
const stubGetRevisions: GetRevisionsResponse = { revisions: [] };
const stubPageChangeView: PageChangeViewResponse = {
  page_id: '',
  current_revision_id: '',
  base_revision_id: '',
  renderer_version: '',
  mode: 'full',
  reason: 'no_change',
  blocks: [],
  changed_blocks: 0,
};
const stubListNotifications: ListNotificationsResponse = { notifications: [], pager: stubPager };
const stubMarkAllAsRead: MarkAllAsReadResponse = { ok: true };
const stubNotificationStatus: NotificationStatusResponse = { count: 0 };
const stubNotificationsToken: NotificationsTokenResponse = {
  token: '',
  selfUserId: '',
  expiresAt: '',
};
const stubOpenNotification: OpenNotificationResponse = {
  notification: {
    _id: '',
    user: '',
    targetModel: 'Page',
    target: { _id: '', path: '', status: null },
    action: 'COMMENT',
    status: 'OPENED',
    actionUsers: [],
    createdAt: '',
  },
};

// Page stub — every optional field omitted so the schema's defaults
// kick in (commentCount default 0, etc.).
const stubPage: Page = {
  _id: '',
  path: '',
  commentCount: 0,
  createdAt: '',
  likerCount: 0,
  seenUsersCount: 0,
  isLiked: false,
  contentType: 'markdown',
};

const stubPageWithRevision: GetPageResponse = {
  page: {
    _id: '',
    path: '',
    revision: {
      _id: '',
      path: '',
      body: '',
      format: 'markdown',
      createdAt: '',
      contentType: 'markdown',
    },
    commentCount: 0,
    createdAt: '',
    likerCount: 0,
    seenUsersCount: 0,
    isLiked: false,
    contentType: 'markdown',
    access: null,
  },
};

const stubPageResponse = { page: stubPage };
// A path operation answers its existing 200 or, while it is still running, a 202. The flag is never set; it only
// makes both branches part of the handler's type so the typed client sees both statuses.
const stubHierarchyPending = false as boolean;
const stubHierarchyPendingBody = { outcome: 'pending' as const, operationId: '' };
const stubMovePreview: MovePreview = {
  mode: 'legacy',
  sameScope: true,
  visiblePageCount: 0,
  visibleAnchorCount: 0,
  canExecute: true,
  allowedStrategies: [],
  previewToken: null,
  effects: [],
  confirmation: {},
};
const stubListPages: ListPagesResponse = { pages: [], pager: stubPager, portalPage: null, total: 0, portalPathOccupied: false };
const stubListPageChildren: ListPageChildrenResponse = { children: [] };
const stubSeenUsers: SeenUsersResponse = { seenUsers: [], seenUsersCount: 0 };
const stubWatchStatus: WatchStatusResponse = { watching: false };
const stubPreview: PreviewPageResponse = {};
const stubArtifactUrl: MintArtifactUrlResponse = {
  url: 'https://artifacts.example.net/api/artifact/000000000000000000000000/000000000000000000000000?t=stub',
  expiresAt: '',
};
const stubWsToken: WsTokenResponse = {
  wsToken: '',
  pageId: '',
  expiresAt: '',
  readonly: false,
};
const stubPresenceToken: PresenceTokenResponse = {
  token: '',
  pageId: '',
  selfUserId: '',
  expiresAt: '',
};
const stubLikers: LikersResponse = { users: [], totalCount: 0 };

const stubCreateDraft: CreateDraftResponse = { pageId: '' };
const stubListDrafts: ListDraftsResponse = { drafts: [] };
const stubAutocomplete: AutocompleteResponse = { results: [] };
const stubAttachment = {
  _id: '',
  page: '',
  creator: stubUserPublic,
  filePath: '',
  fileName: '',
  originalName: '',
  fileFormat: '',
  fileSize: 0,
  createdAt: '',
  url: '',
  originalUrl: '',
  inUse: false,
} as const;
const stubListAttachments: ListAttachmentsResponse = { attachments: [] };
const stubAddAttachment: AddAttachmentResponse = { attachment: stubAttachment, url: '' };
const stubAttachmentUsage: AttachmentUsageResponse = { pagePath: '', latest: [], past: [] };
const stubAttachmentMeta: AttachmentMeta = (() => {
  const { inUse: _inUse, ...rest } = stubAttachment;
  return rest;
})();
const stubUploadAttachment: UploadAttachmentResponse = { url: '', filename: '', mimeType: '', sizeBytes: 0 };
const stubRemoveAttachment: RemoveAttachmentResponse = { success: true };
const stubUploadPolicy: UploadPolicyResponse = {
  allowedMimeTypes: [],
  extensionHints: {},
  maxBytes: { attachment: 0 },
  profilePicture: { allowedMimeTypes: [], maxBytes: 0 },
};
const stubBeginAttachmentUpload: BeginAttachmentUploadResponse = {
  upload_url: '',
  method: 'PUT',
  headers: {},
  expires_at: '',
  max_bytes: 0,
  instructions: '',
};
const stubPutAttachmentUpload: PutAttachmentUploadResponse = {
  attachment: { id: '', originalName: '', fileFormat: '', fileSize: 0, url: '', createdAt: '' },
  url: '',
  markdown: '',
};
const stubSearchPages: SearchPagesResponse = { meta: { total: 0, results: 0 }, data: [] };
const stubCryptoStatus: CryptoStatusResponse = {
  encryptionConfigured: false,
  unencryptedCount: 0,
  encryptedCount: 0,
  entries: [],
};
const stubReencrypt: ReencryptResponse = { rewritten: 0, alreadyEncrypted: 0, missing: 0 };

// Batch 9 — admin sub-contract stubs.
const stubGetAppSettings: GetAppSettingsResponse = {
  app: { title: '', confidential: '' },
  isUploadable: false,
  registrationMode: 'Open',
  setupChecklistDismissed: false,
};
const stubUpdateAppSettings: UpdateAppSettingsResponse = { ok: true };
const stubSecuritySettings: GetSecuritySettingsResponse = {
  trustedProxyCidrs: [],
  registrationMode: 'Open',
  registrationWhiteList: [],
  linkCardEnabled: true,
  htmlSanitizationEnabled: true,
  registrationMethods: 'all',
};
const stubTwoFactorRequirement: TwoFactorRequirementResponse = {
  required: false,
  conditions: { encryption: false, twoFactor: false, backupCodes: false, recentSignIn: false },
  usersToBeAsked: 0,
};
const stubArtifactSettings: GetArtifactSettingsResponse = {
  deliveryMode: 'disabled',
  artifactOrigin: null,
  crowiOrigin: null,
  writeEnabled: false,
  sameOriginInactiveReason: null,
  settings: { sameOriginEnabled: false, allowWebFonts: false, maxBytes: 0 },
};
const stubMailSettings: GetMailSettingsResponse = {
  from: '',
  activeDriver: '',
  activePlugin: '',
  ready: false,
};
const stubUpdateMailSettings: UpdateMailSettingsResponse = { ok: true };
const stubSendTestMail: SendTestMailResponse = { ok: true, to: '' };
const stubStorageStatus: GetStorageStatusResponse = { active: null, drivers: [] };
const stubSearchStatus: GetSearchStatusResponse = { active: null, drivers: [] };
const stubSearchMissSettings: AdminSearchMissSettings = { enabled: false, retentionDays: 90, storedCount: 0 };
const stubSearchMissQueries: AdminSearchMissQueryList = { meta: { groups: 0, truncated: false }, data: [] };
const stubDeleteSearchMissQueries: DeleteAdminSearchMissQueriesResponse = { deleted: 0 };
const stubAdminPager = {
  page: 1,
  pagesCount: 0,
  pages: [] as number[],
  total: 0,
  previous: null,
  previousDots: false,
  next: null,
  nextDots: false,
};
const stubListAdminUsers: ListAdminUsersResponse = { users: [], pager: stubAdminPager };
const stubSearchAdminUsersByEmail: SearchAdminUsersByEmailResponse = { users: [] };
const stubInviteUsers: InviteUsersResponse = { results: [] };
const stubAdminUserMutation: AdminUserMutationResponse = { user: stubUserPublic };
const stubResetPassword: ResetPasswordResponse = { user: stubUserPublic };
const stubResetTwoFactor: ResetTwoFactorResponse = { removed: false };
const stubUnlinkUserIdentity: UnlinkUserIdentityResponse = { user: stubUserPublic, passwordSetup: null };
const stubDeleteAdminUser: DeleteAdminUserResponse = { deletedId: '' };
const stubPendingUsersCount: PendingUsersCountResponse = { count: 0 };
const stubListPlugins: ListPluginsResponse = { plugins: [] };
const stubPluginConfig: PluginConfigResponse = { name: '', fields: [], values: {} };
const stubUpdatePluginConfig: UpdatePluginConfigResponse = { ok: true, hotReloaded: false, reconfigureFailed: false, verificationResults: [] };
const stubPluginReadiness: ConfigReadinessResponse = { issues: [] };
const stubClearRenderCache: ClearRenderCacheResponse = { ok: true, clearedAt: '', removedCount: 0 };

// app boot / token-auth / me / user — 20 routes. The `_id` user is
// freshly spelt out in `tokenMeRoute` because the user shape returned
// by `/auth/me` (legacy JWT verify endpoint) embeds `status` and is
// nominally different from `stubUser` (no `status` field).
const appAuthMeUserChain = new OpenAPIHono()
  .openapi(appRoutes.getAppInfoRoute, (c) =>
    c.json(
      {
        title: null,
        confidential: null,
        version: '',
        apiVersion: 'v2',
        capabilities: [],
        canSelfRegister: true,
        registration: 'open' as const,
        rendererStylesheets: [],
        artifactDelivery: { enabled: false, origin: null },
        authorityMode: 'legacy',
        htmlSanitizationEnabled: true,
        passwordSignIn: 'all',
      } satisfies AppInfoResponse,
      200,
    ),
  )
  .openapi(installerRoutes.getInstallerStatusRoute, (c) => c.json({ status: 'installer_required' } satisfies InstallerStatusResponse, 200))
  .openapi(installerRoutes.createAdminRoute, (c) => c.json({ status: 'ok' } satisfies CreateAdminResponse, 200))
  .openapi(tokenAuthRoutes.tokenLoginRoute, (c) => c.json(stubTokens, 200))
  .openapi(tokenAuthRoutes.tokenRegisterRoute, (c) => c.json({ status: 'confirmation_required' as const }, 200))
  .openapi(inviteAcceptRoutes.invitePreviewRoute, (c) => c.json({ email: 'stub@example.com' }, 200))
  .openapi(inviteAcceptRoutes.acceptInviteRoute, (c) => c.json(stubTokens, 200))
  .openapi(passwordResetRoutes.forgotPasswordRoute, (c) => c.json({ ok: true as const }, 200))
  .openapi(passwordResetRoutes.validateResetTokenRoute, (c) => c.json({ ok: true as const }, 200))
  .openapi(passwordResetRoutes.selfResetPasswordRoute, (c) => c.json(stubTokens, 200))
  .openapi(activationRoutes.validateActivationTokenRoute, (c) => c.json({ ok: true as const }, 200))
  .openapi(activationRoutes.activateAccountRoute, (c) => c.json(stubTokens, 200))
  .openapi(emailChangeRoutes.validateEmailChangeTokenRoute, (c) => c.json({ ok: true as const, email: 'stub@example.com' }, 200))
  .openapi(emailChangeRoutes.confirmEmailChangeRoute, (c) => c.json({ ok: true as const, email: 'stub@example.com' }, 200))
  .openapi(tokenAuthRoutes.tokenRefreshRoute, (c) => c.json(stubTokens, 200))
  .openapi(tokenAuthRoutes.tokenLogoutRoute, (c) => c.json({ message: '' }, 200))
  .openapi(tokenAuthRoutes.tokenMeRoute, (c) =>
    c.json(
      {
        user: {
          id: '',
          username: '',
          email: 'stub@example.com',
          name: '',
          status: 0,
          admin: false,
          createdAt: '',
        },
        credential: { kind: 'web' as const, scopes: [] },
      },
      200,
    ),
  )
  .openapi(meRoutes.getProfileRoute, (c) => c.json(stubProfile, 200))
  .openapi(meRoutes.updateProfileRoute, (c) => c.json(stubProfile, 200))
  .openapi(meRoutes.updateThemeRoute, (c) => c.json({ status: 'ok' as const, theme: 'system' as const }, 200))
  .openapi(meRoutes.uploadPictureRoute, (c) => c.json({ status: true } satisfies PictureUploadResponse, 200))
  .openapi(meRoutes.deletePictureRoute, (c) => c.json({ status: 'ok' } satisfies SuccessResponse, 200))
  .openapi(meRoutes.updatePasswordRoute, (c) =>
    c.json({ status: 'ok', message: '', accessToken: '', refreshToken: '', expiresIn: 0 } satisfies PasswordUpdateSuccess, 200),
  )
  .openapi(meRoutes.recentlyViewedPagesRoute, (c) => c.json({ pages: [] } satisfies RecentlyViewedPagesResponse, 200))
  .openapi(meRoutes.myRolesRoute, (c) => c.json({ roles: [], implicitRoles: [] }, 200))
  .openapi(accessTokenRoutes.listAccessTokensRoute, (c) => c.json({ accessTokens: [] } satisfies ListAccessTokensResponse, 200))
  .openapi(accessTokenRoutes.createAccessTokenRoute, (c) => c.json(stubCreateAccessToken, 201))
  .openapi(accessTokenRoutes.deleteAccessTokenRoute, (c) => c.json(stubAccessToken, 200))
  .openapi(userRoutes.getUserPageRoute, (c) => c.json(stubUserPage, 200))
  .openapi(userRoutes.getUserBookmarksRoute, (c) => c.json(stubUserBookmarks, 200))
  .openapi(userRoutes.getUserPagesRoute, (c) => c.json(stubUserPages, 200))
  .openapi(userRoutes.getUserSubpagesRoute, (c) => c.json(stubUserPages, 200))
  .openapi(userRoutes.listMembersRoute, (c) => c.json(stubListUsers, 200));

// bookmark / backlink / comment / revision — 11 routes. Revision's
// list-by-ids endpoint registers before the by-id endpoint to mirror
// the runtime chain (first-match-wins on the Hono router).
const bookmarkBacklinkCommentRevisionChain = new OpenAPIHono()
  .openapi(bookmarkRoutes.getBookmarkRoute, (c) => c.json(stubGetBookmarkResponse, 200))
  .openapi(bookmarkRoutes.listMyBookmarksRoute, (c) => c.json(stubListMyBookmarks, 200))
  .openapi(bookmarkRoutes.addBookmarkRoute, (c) => c.json(stubBookmarkResponse, 200))
  .openapi(bookmarkRoutes.removeBookmarkRoute, (c) => c.json(stubRemoveBookmark, 200))
  .openapi(backlinkRoutes.getBacklinksRoute, (c) => c.json(stubBacklinks, 200))
  .openapi(wikiGuidelinesRoutes.getWikiGuidelinesRoute, (c) => c.json(stubWikiGuidelines, 200))
  .openapi(commentRoutes.listCommentsRoute, (c) => c.json(stubListComments, 200))
  .openapi(commentRoutes.addCommentRoute, (c) => c.json(stubAddComment, 200))
  .openapi(commentRoutes.deleteCommentRoute, (c) => c.json(stubDeleteComment, 200))
  .openapi(revisionRoutes.listRevisionsRoute, (c) => c.json(stubListRevisions, 200))
  // `/pages/revisions` (list-by-ids) registers before `/pages/revisions/{id}`
  // to match the runtime chain — see the contract file header for why
  // ordering matters.
  .openapi(revisionRoutes.getRevisionsRoute, (c) => c.json(stubGetRevisions, 200))
  .openapi(revisionRoutes.getRevisionRoute, (c) => c.json(stubGetRevision, 200))
  .openapi(revisionRoutes.getPageChangesRoute, (c) => c.json(stubPageChangeView, 200))
  // RFC-0021 Phase 3 — the merged timeline sits with the revision routes: it is
  // the same page-scoped read, and this is the shallower of the two `/pages/*`
  // chains (the split exists to keep the inferred types under TS2589).
  .openapi(getPageHistoryRoute, (c) => c.json(stubPageHistory, 200));

// page / page-preview / artifact / pageCollab / presence — 19 routes. Page CRUD
// registers AFTER revision in the runtime chain so the shared
// `/pages/*` `createJwtAuth` apply in revision is reused. Inside this
// block, literal sub-paths (`/pages/list`, `/pages/grant`, `/pages/seen`,
// `/pages/seen-users`, `/pages/like`, `/pages/unlike`, `/pages/watch`,
// `/pages/revert`, `/pages/rename`) come before the bare `/pages` CRUD
// endpoints — same first-match-wins ordering used by the revision /
// notification chains.
const pageChain = new OpenAPIHono()
  .openapi(pageRoutes.getPageRoute, (c) => c.json(stubPageWithRevision, 200))
  .openapi(pageRoutes.getPageSectionRoute, (c) =>
    c.json({ section: { pageId: '', path: '', revisionId: '', anchorId: '', level: 1, text: '', body: '' } }, 200),
  )
  .openapi(pageRoutes.listPagesRoute, (c) => c.json(stubListPages, 200))
  .openapi(pageRoutes.listPageChildrenRoute, (c) => c.json(stubListPageChildren, 200))
  .openapi(pageRoutes.createPageRoute, (c) => c.json(stubPageResponse, 200))
  .openapi(pageRoutes.resumePageCreationRoute, (c) => c.json({ outcome: 'created' as const, pageId: '' }, 200))
  .openapi(pageRoutes.cancelPageCreationRoute, (c) => c.json({ outcome: 'cancelled' as const, pageId: '' }, 200))
  .openapi(pageRoutes.updatePageRoute, (c) => c.json(stubPageResponse, 200))
  .openapi(pageRoutes.setPageGrantRoute, (c) => c.json(stubPageResponse, 200))
  .openapi(pageRoutes.seenPageRoute, (c) => c.json(stubSeenUsers, 200))
  .openapi(pageRoutes.getSeenUsersRoute, (c) => c.json(stubSeenUsers, 200))
  .openapi(pageRoutes.likePageRoute, (c) => c.json(stubPageResponse, 200))
  .openapi(pageRoutes.unlikePageRoute, (c) => c.json(stubPageResponse, 200))
  // `granted: false` mirrors the pass-through case (public / creator /
  // already-granted) — spread `stubPageWithRevision` (not the bare
  // `stubPageResponse`) since `ClaimPageLinkAccessResponseSchema` requires
  // the revision-populated `PageWithRevisionSchema`.
  .openapi(pageRoutes.claimPageLinkAccessRoute, (c) => c.json({ ...stubPageWithRevision, granted: false }, 200))
  .openapi(pageRoutes.getWatchStatusRoute, (c) => c.json(stubWatchStatus, 200))
  .openapi(pageRoutes.setWatchStatusRoute, (c) => c.json(stubWatchStatus, 200))
  .openapi(pageRoutes.deletePageRoute, (c) => (stubHierarchyPending ? c.json(stubHierarchyPendingBody, 202) : c.json(stubPageResponse, 200)))
  .openapi(pageRoutes.revertDeletedPageRoute, (c) => (stubHierarchyPending ? c.json(stubHierarchyPendingBody, 202) : c.json(stubPageResponse, 200)))
  .openapi(pageRoutes.revertToRevisionRoute, (c) => c.json(stubPageResponse, 200))
  .openapi(pageRoutes.movePagePreviewRoute, (c) => c.json(stubMovePreview, 200))
  .openapi(pageRoutes.trashPagePreviewRoute, (c) => c.json(stubMovePreview, 200))
  .openapi(pageRoutes.restorePagePreviewRoute, (c) => c.json(stubMovePreview, 200))
  .openapi(pageRoutes.renamePageRoute, (c) =>
    stubHierarchyPending ? c.json(stubHierarchyPendingBody, 202) : c.json({ ...stubPageResponse, renamed_count: 1 }, 200),
  )
  .openapi(pageRoutes.renameSubtreeRoute, (c) => (stubHierarchyPending ? c.json(stubHierarchyPendingBody, 202) : c.json({ renamed_count: 0 }, 200)))
  // page-preview — single endpoint, `/pages/preview` (literal under
  // `/pages/*`). Method is POST so it does not collide with GET /pages
  // (getPage) or POST /pages (createPage) — Hono dispatches by
  // method+path so this is purely organisational.
  .openapi(pagePreviewRoutes.previewPageRoute, (c) => c.json(stubPreview, 200))
  // Artifact URL minting — same `/pages/{id}/<suffix>` shape family (24-hex id,
  // no collision with literal paths like `/pages/list`).
  .openapi(artifactRoutes.mintArtifactUrlRoute, (c) => c.json(stubArtifactUrl, 200))
  .openapi(artifactRoutes.mintEmbeddedArtifactUrlRoute, (c) => c.json(stubArtifactUrl, 200))
  // pageCollab + presence — `/pages/{id}/<suffix>` routes that share
  // the revision handler's `/pages/*` jwtAuth apply. RFC-0003 wsToken
  // and RFC-0005 presence token / likers list. The path uses a 24-hex
  // ObjectId in position 2 vs. the literal `/pages/list` etc., so no
  // matcher collision is possible.
  .openapi(pageCollabRoutes.getYjsTokenRoute, (c) => c.json(stubWsToken, 200))
  .openapi(presenceRoutes.getPresenceTokenRoute, (c) => c.json(stubPresenceToken, 200))
  .openapi(presenceRoutes.getLikersRoute, (c) => c.json(stubLikers, 200));

// Batch move (`/pages/batch-moves*`). Its own chain so `pageChain` does not grow toward TS2589.
const batchMoveChain = new OpenAPIHono()
  .openapi(batchMoveRoutes.batchMovePreviewRoute, (c) =>
    c.json(
      {
        notice: '',
        canExecute: false,
        previewToken: null,
        accessChange: null,
        limits: { maxEntries: 0, maxPages: 0, entries: 0, pages: 0 },
        entries: [],
        conflicts: [],
      },
      200,
    ),
  )
  .openapi(batchMoveRoutes.batchMoveExecuteRoute, (c) => c.json({ outcome: 'pending' as const, operationId: '', retryAt: null }, 202))
  .openapi(batchMoveRoutes.batchMoveStatusRoute, (c) =>
    c.json(
      {
        operationId: '',
        state: 'pending' as const,
        counts: { entries: 0, pages: 0, sealed: 0, moved: 0, released: 0, redirects: 0 },
        blocked: null,
        resumable: false,
        undoable: false,
      },
      200,
    ),
  )
  .openapi(batchMoveRoutes.batchMoveReverseRoute, (c) =>
    c.json({ operationId: '', notice: '', state: 'succeeded' as const, moves: [], remaining: 0, entries: [] }, 200),
  );

const lateContractApp = new OpenAPIHono()
  // Batch 6 — draft / autocomplete / attachment (RFC-0004). The
  // literal sub-paths (`/pages/drafts`, `/pages/autocomplete`,
  // `/pages/{pageId}/attachments[/usage]`) all sit under `/pages/*`
  // but use distinct method+path tuples, so they do not collide with
  // the page / revision routes above (Hono dispatches by full
  // method+path). The attachment usage route registers before the
  // bare list route to match the runtime chain.
  .openapi(draftRoutes.createDraftRoute, (c) => c.json(stubCreateDraft, 201))
  .openapi(draftRoutes.listDraftsRoute, (c) => c.json(stubListDrafts, 200))
  .openapi(draftRoutes.cancelDraftRoute, (c) => c.json(stubCreateDraft, 200))
  .openapi(autocompleteRoutes.autocompleteUsersRoute, (c) => c.json(stubAutocomplete, 200))
  .openapi(autocompleteRoutes.autocompletePagesRoute, (c) => c.json(stubAutocomplete, 200))
  .openapi(attachmentRoutes.getAttachmentUsageRoute, (c) => c.json(stubAttachmentUsage, 200))
  .openapi(attachmentRoutes.listAttachmentsRoute, (c) => c.json(stubListAttachments, 200))
  .openapi(attachmentRoutes.addAttachmentRoute, (c) => c.json(stubAddAttachment, 200))
  .openapi(attachmentRoutes.uploadAttachmentRoute, (c) => c.json(stubUploadAttachment, 200))
  .openapi(attachmentRoutes.getAttachmentMetaRoute, (c) => c.json(stubAttachmentMeta, 200))
  .openapi(attachmentRoutes.removeAttachmentRoute, (c) => c.json(stubRemoveAttachment, 200))
  .openapi(attachmentRoutes.getUploadPolicyRoute, (c) => c.json(stubUploadPolicy, 200))
  .openapi(attachmentRoutes.beginAttachmentUploadRoute, (c) => c.json(stubBeginAttachmentUpload, 200))
  .openapi(attachmentRoutes.putAttachmentUploadRoute, (c) => c.json(stubPutAttachmentUpload, 201))
  .openapi(attachmentRoutes.embedHtmlRoute, (c) => c.json(stubPutAttachmentUpload, 201))
  // Batch 7 — search. Singleton literal path `/search`, installs jwtAuth
  // on the path itself (no other handler owns `/search`). Registered
  // before notification to mirror the buildHonoApp chain.
  .openapi(searchRoutes.searchPagesRoute, (c) => c.json(stubSearchPages, 200))
  // Batch 8 — adminCrypto. Two literal paths under `/admin/crypto/*`,
  // admin-only (first time `createJwtAdminRequired(crowi)` lands on
  // Hono). Registered between search and notification to mirror the
  // buildHonoApp chain.
  .openapi(adminCryptoRoutes.getCryptoStatusRoute, (c) => c.json(stubCryptoStatus, 200))
  .openapi(adminCryptoRoutes.reencryptAllRoute, (c) => c.json(stubReencrypt, 200))
  .openapi(notificationRoutes.listNotificationsRoute, (c) => c.json(stubListNotifications, 200))
  .openapi(notificationRoutes.markAllAsReadRoute, (c) => c.json(stubMarkAllAsRead, 200))
  // `/notifications/token` + `/notifications/status` are literal paths
  // and MUST register before `/notifications/{id}/open` so the template
  // route never shadows them (same first-match-wins reason as the
  // revision chain).
  .openapi(notificationRoutes.getNotificationsTokenRoute, (c) => c.json(stubNotificationsToken, 200))
  .openapi(notificationRoutes.getUnreadCountRoute, (c) => c.json(stubNotificationStatus, 200))
  .openapi(notificationRoutes.openNotificationRoute, (c) => c.json(stubOpenNotification, 200));

/**
 * Batch 9 — admin sub-contracts (26 endpoints across two chains), plus
 * `admin.artifact` (2 endpoints):
 *
 * - `adminSettingsContractApp`: the read+write settings sub-contracts
 *   (app / artifact / auth / security / wiki-guidelines / mail / storage /
 *   search / search-misses) = 18 routes.
 * - `adminUsersPluginsContractApp`: the larger users (10) + plugins (6)
 *   sub-contracts = 16 routes.
 *
 * Phase 6 (TS2589 escape hatch removal) — these chains are no longer
 * concatenated onto a single `contractApp` via `.route('/', sub)`.
 * Instead, every chain stands alone and `CrowiApiClient` below is an
 * intersection of their `hc<...>` return types, which `hc<T>` happily
 * collapses via its built-in `UnionToIntersection<Client<T, Prefix>>`
 * plumbing.
 */
const adminSettingsContractApp = new OpenAPIHono()
  .openapi(adminAppRoutes.getAppSettingsRoute, (c) => c.json(stubGetAppSettings, 200))
  .openapi(adminAppRoutes.updateAppSettingsRoute, (c) => c.json(stubUpdateAppSettings, 200))
  .openapi(adminSecurityRoutes.getSecuritySettingsRoute, (c) => c.json(stubSecuritySettings, 200))
  .openapi(adminSecurityRoutes.updateSecuritySettingsRoute, (c) => c.json(stubSecuritySettings, 200))
  .openapi(adminSecurityRoutes.getTwoFactorRequirementRoute, (c) => c.json(stubTwoFactorRequirement, 200))
  .openapi(adminSecurityRoutes.updateTwoFactorRequirementRoute, (c) => c.json(stubTwoFactorRequirement, 200))
  .openapi(adminWikiGuidelinesRoutes.updateWikiGuidelinesRoute, (c) => c.json(stubWikiGuidelines, 200))
  .openapi(adminArtifactRoutes.getArtifactSettingsRoute, (c) => c.json(stubArtifactSettings, 200))
  .openapi(adminArtifactRoutes.updateArtifactSettingsRoute, (c) => c.json(stubArtifactSettings, 200))
  .openapi(adminMailRoutes.getMailSettingsRoute, (c) => c.json(stubMailSettings, 200))
  .openapi(adminMailRoutes.updateMailSettingsRoute, (c) => c.json(stubUpdateMailSettings, 200))
  .openapi(adminMailRoutes.sendTestMailRoute, (c) => c.json(stubSendTestMail, 200))
  .openapi(adminStorageRoutes.getStorageStatusRoute, (c) => c.json(stubStorageStatus, 200))
  .openapi(adminSearchRoutes.getSearchStatusRoute, (c) => c.json(stubSearchStatus, 200))
  .openapi(adminSearchMissRoutes.getSearchMissSettingsRoute, (c) => c.json(stubSearchMissSettings, 200))
  .openapi(adminSearchMissRoutes.updateSearchMissSettingsRoute, (c) => c.json(stubSearchMissSettings, 200))
  .openapi(adminSearchMissRoutes.listSearchMissQueryGroupsRoute, (c) => c.json(stubSearchMissQueries, 200))
  .openapi(adminSearchMissRoutes.deleteSearchMissQueriesRoute, (c) => c.json(stubDeleteSearchMissQueries, 200));

const adminUsersPluginsContractApp = new OpenAPIHono()
  // admin.users — 15 endpoints. Literal `/admin/users/search` and
  // `/admin/users/pending-count` register before `/admin/users/{id}`
  // paths so they do not collide with the id-template routes (Hono
  // matches first-defined).
  .openapi(adminUsersRoutes.listUsersRoute, (c) => c.json(stubListAdminUsers, 200))
  .openapi(adminUsersRoutes.retryUserHomeRoute, (c) => c.json({ state: 'done' as const, code: null }, 200))
  .openapi(adminUsersRoutes.searchUsersByEmailRoute, (c) => c.json(stubSearchAdminUsersByEmail, 200))
  .openapi(adminUsersRoutes.pendingUsersCountRoute, (c) => c.json(stubPendingUsersCount, 200))
  .openapi(adminUsersRoutes.inviteUsersRoute, (c) => c.json(stubInviteUsers, 200))
  .openapi(adminUsersRoutes.editUserRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.makeAdminRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.removeFromAdminRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.activateUserRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.suspendUserRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.resetPasswordRoute, (c) => c.json(stubResetPassword, 200))
  .openapi(adminUsersRoutes.resetTwoFactorRoute, (c) => c.json(stubResetTwoFactor, 200))
  .openapi(adminUsersRoutes.resendInviteRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.updateUserEmailRoute, (c) => c.json(stubAdminUserMutation, 200))
  .openapi(adminUsersRoutes.unlinkUserIdentityRoute, (c) => c.json(stubUnlinkUserIdentity, 200))
  .openapi(adminUsersRoutes.deleteUserRoute, (c) => c.json(stubDeleteAdminUser, 200))
  // admin.plugins — 6 endpoints. `readiness`, `clear-all` and
  // `clear-plugin` use different literal paths so no collision risk.
  .openapi(adminPluginsRoutes.listPluginsRoute, (c) => c.json(stubListPlugins, 200))
  .openapi(adminPluginsRoutes.getPluginConfigRoute, (c) => c.json(stubPluginConfig, 200))
  .openapi(adminPluginsRoutes.updatePluginConfigRoute, (c) => c.json(stubUpdatePluginConfig, 200))
  .openapi(adminPluginsRoutes.getPluginReadinessRoute, (c) => c.json(stubPluginReadiness, 200))
  .openapi(adminPluginsRoutes.clearRenderCacheAllRoute, (c) => c.json(stubClearRenderCache, 200))
  .openapi(adminPluginsRoutes.clearRenderCachePluginRoute, (c) => c.json(stubClearRenderCache, 200));

const stubPasswordSignInStatus: PasswordSignInStatusResponse = {
  scope: 'all',
  canEnable: false,
  hasUsableProvider: false,
  passkeyAvailable: false,
  usersWithoutSignInMethod: 0,
  adminsWithoutPassword: 0,
  canSendPasswordReset: false,
};

const stubAuthProvider = {
  name: '',
  plugin: '',
  kind: 'oauth2' as const,
  buttonLabel: '',
  configured: true,
  syncsExternalRoles: false,
  directory: 'absent' as const,
  enabled: true,
  linkedUsers: 0,
  usersWithoutOtherSignIn: 0,
  usersNeedingSetup: 0,
};

/** `admin.auth-providers` and `admin.password-sign-in` — 8 routes, on their own chain (TS2589 mitigation, see the file header). */
const adminAuthProvidersContractApp = new OpenAPIHono()
  .openapi(adminPasswordSignInRoutes.getPasswordSignInRoute, (c) => c.json(stubPasswordSignInStatus, 200))
  .openapi(adminPasswordSignInRoutes.updatePasswordSignInRoute, (c) => c.json(stubPasswordSignInStatus, 200))
  .openapi(adminAuthProvidersRoutes.listAuthProvidersRoute, (c) =>
    c.json({ items: [], canSendPasswordReset: true, passwordSignInScope: 'all' as const, passkeyAvailable: false }, 200),
  )
  .openapi(adminAuthProvidersRoutes.updateAuthProviderRoute, (c) => c.json(stubAuthProvider, 200))
  .openapi(adminAuthProvidersRoutes.listExternalRolesRoute, (c) => c.json({ status: 'ok' as const, roles: [] }, 200))
  .openapi(adminAuthProvidersRoutes.createSyncRunRoute, (c) =>
    c.json(
      {
        runId: '',
        counts: { reconciled: 0, changed: 0, unchanged: 0, failed: 0, notReached: 0 },
        deltas: { applied: 0, pending: 0, refused: 0, notSettled: 0, notStarted: 0 },
        departed: [],
        departedTruncated: false,
        next: null,
        stoppedBy: null,
      },
      200,
    ),
  )
  .openapi(adminAuthTestSignInRoutes.startAuthTestSignInRoute, (c) => c.json({ authorizationUrl: '' }, 200))
  .openapi(adminAuthTestSignInRoutes.getAuthTestSignInResultRoute, (c) =>
    c.json(
      {
        provider: '',
        exchange: { status: 'passed' as const },
        profile: { status: 'not-run' as const },
        group: null,
        requiredRoles: null,
        mappings: null,
        roles: null,
      },
      200,
    ),
  );

/**
 * Page authorization administration (RFC-0026): Roles, members, external keys, the root policy, the audit
 * trail, the recovery listing and the sweep — 17 routes on their own chain (TS2589 mitigation, see the
 * file header). `/admin/roles/external-key` registers before the `/admin/roles/{id}` routes.
 */
const stubAdminRole = {
  id: '',
  displayName: '',
  normalizedName: '',
  description: '',
  color: null,
  order: 0,
  membership: 'explicit' as const,
  protected: false,
  status: 'active' as const,
};
const stubAdminExternalKey = { operationId: '', outcome: 'applied' as const, externalKey: { provider: '', externalId: '', roleId: '', present: true } };
const stubMembershipResult = { operationId: '', outcome: 'applied' as const, roleIds: [], generation: 0 };
const stubRecoveryCategory = { items: [], total: 0, truncated: false };
const adminAuthorizationContractApp = new OpenAPIHono()
  .openapi(adminRolesRoutes.listRolesRoute, (c) => c.json({ items: [], next: null }, 200))
  .openapi(adminRolesRoutes.lookupRoleExternalKeyRoute, (c) => c.json({ item: null }, 200))
  .openapi(adminRolesRoutes.createRoleRoute, (c) => c.json({ operationId: '', outcome: 'applied' as const, role: stubAdminRole }, 201))
  .openapi(adminRolesRoutes.updateRoleRoute, (c) => c.json({ operationId: '', outcome: 'applied' as const, role: stubAdminRole }, 200))
  .openapi(adminRolesRoutes.deleteRoleRoute, (c) => c.json({ operationId: '', outcome: 'applied' as const, roleId: '', status: 'inactive' as const }, 200))
  .openapi(adminRolesRoutes.listRoleMembersRoute, (c) => c.json({ items: [], next: null }, 200))
  .openapi(adminRolesRoutes.addRoleMemberRoute, (c) => c.json(stubMembershipResult, 200))
  .openapi(adminRolesRoutes.removeRoleMemberRoute, (c) => c.json(stubMembershipResult, 200))
  .openapi(adminRolesRoutes.getRoleUsageRoute, (c) => c.json({ items: [], next: null, members: false }, 200))
  .openapi(adminRolesRoutes.listRoleExternalKeysRoute, (c) => c.json({ items: [], next: null }, 200))
  .openapi(adminRolesRoutes.setRoleExternalKeyRoute, (c) => c.json(stubAdminExternalKey, 200))
  .openapi(adminRolesRoutes.updateRoleExternalKeyLabelRoute, (c) => c.json(stubAdminExternalKey, 200))
  .openapi(adminRolesRoutes.unsetRoleExternalKeyRoute, (c) => c.json(stubAdminExternalKey, 200))
  .openapi(adminAccessRoutes.getRootPolicyRoute, (c) =>
    c.json(
      { health: 'healthy' as const, policyId: '', headRevision: '', authorizationEpoch: 0, bindings: [], everyoneRoleId: '', roleNames: {}, userNames: {} },
      200,
    ),
  )
  .openapi(adminAccessRoutes.updateRootPolicyRoute, (c) => c.json({ operationId: '', outcome: 'applied' as const, policyId: '', policyRevision: '' }, 200))
  .openapi(adminAccessRoutes.listAuthorizationAuditRoute, (c) => c.json({ items: [], next: null, userNames: {} }, 200))
  .openapi(adminAccessRoutes.getRecoveryReportRoute, (c) =>
    c.json(
      {
        categories: {
          'dangling-pointer': stubRecoveryCategory,
          'head-without-rows': stubRecoveryCategory,
          'manager-less': stubRecoveryCategory,
          'stale-marker': stubRecoveryCategory,
          'expired-operation': stubRecoveryCategory,
          'marker-value-diverged': stubRecoveryCategory,
          'recovery-required-operation': stubRecoveryCategory,
          'pending-creation': stubRecoveryCategory,
          'held-search-work': stubRecoveryCategory,
          'pointer-gate': stubRecoveryCategory,
          'malformed-marker-evidence': stubRecoveryCategory,
        },
        healthIssues: stubRecoveryCategory,
      },
      200,
    ),
  )
  .openapi(adminAccessRoutes.runAuthorizationSweepRoute, (c) =>
    c.json(
      {
        counts: { resumed: 0, completed: 0, pending: 0, publishedRevisions: 0, issues: 0 },
        issues: [],
        nextCursor: null,
        creations: { published: 0, issues: [], nextCursor: { done: true as const } },
        searchWork: { processed: 0, failures: [], nextCursor: { done: true as const } },
      },
      200,
    ),
  )
  .openapi(adminAccessRoutes.resumeAdminPageCreationRoute, (c) => c.json({ outcome: 'created' as const, pageId: '' }, 200))
  .openapi(adminAccessRoutes.cancelAdminPageCreationRoute, (c) => c.json({ outcome: 'cancelled' as const, pageId: '' }, 200))
  .openapi(adminAccessRoutes.getRecoveryRepairRoute, (c) => c.json({ operationId: '', outcome: 'repaired' as const, resolution: 'applied' as const }, 200))
  .openapi(adminAccessRoutes.resumeRecoveryRepairRoute, (c) => c.json({ operationId: '', outcome: 'repaired' as const, resolution: 'applied' as const }, 200));

/**
 * A Page's access policy (RFC-0026): the summary, the policy read and its two writes — on their own chain
 * (TS2589 mitigation, see the file header).
 */
const stubPageAccessResult = { operationId: '', outcome: 'applied' as const, action: 'put' as const, policyId: '', policyRevision: '' };
const pageAccessContractApp = new OpenAPIHono()
  .openapi(pageAccessRoutes.getPageAccessSummaryRoute, (c) =>
    c.json(
      {
        authorityMode: 'legacy' as const,
        accountLevel: null,
        operations: null,
        effectiveLevel: null,
        canManage: false as const,
        policyState: null,
        inheritedFrom: null,
        linkClaimantEnabled: null,
      },
      200,
    ),
  )
  .openapi(pageAccessRoutes.getPageAccessPolicyRoute, (c) =>
    c.json(
      {
        view: 'reader' as const,
        policyState: 'inherited' as const,
        policyId: '',
        headRevision: '',
        authorizationEpoch: 0,
        bindings: [],
        everyoneRoleId: '',
        roleNames: {},
        userNames: {},
      },
      200,
    ),
  )
  .openapi(pageAccessRoutes.getPageAccessAffectedPagesRoute, (c) =>
    c.json({ affected: { pages: [], total: 0, hiddenCount: 0 }, ownPolicy: { pages: [], total: 0, hiddenCount: 0 }, limit: 0, truncated: false }, 200),
  )
  .openapi(pageAccessRoutes.checkPageAccessRoute, (c) =>
    c.json(
      {
        pageId: '',
        userId: '',
        policyState: 'inherited' as const,
        inheritedFrom: null,
        evaluation: 'target-account' as const,
        accountLevel: 'none' as const,
        effectiveLevel: 'none' as const,
        operations: null,
        canManage: false,
      },
      200,
    ),
  )
  .openapi(pageAccessRoutes.replacePageAccessPolicyRoute, (c) => c.json(stubPageAccessResult, 200))
  .openapi(pageAccessRoutes.removePageAccessPolicyRoute, (c) => c.json({ ...stubPageAccessResult, action: 'delete' as const }, 200))
  .openapi(pageAccessRoutes.getPageAccessOperationRoute, (c) =>
    c.json({ operationId: '', state: 'running' as const, stage: null, done: null, total: null, code: null }, 200),
  )
  .openapi(pageAccessRoutes.getPageLinkShareRoute, (c) => c.json({ accessKey: '' }, 200))
  .openapi(pageAccessRoutes.regeneratePageLinkShareRoute, (c) => c.json({ accessKey: '' }, 200))
  .openapi(pageAccessRoutes.getPageLinkClaimantsRoute, (c) => c.json({ claimantCount: 0, claimants: [], claimantsTruncated: false }, 200))
  .openapi(pageAccessRoutes.revokePageLinkClaimRoute, (c) => c.json({ revoked: false }, 200));

/** The permission-change plan routes (`/access-change-plans`), on their own chain (TS2589 mitigation, see the file header). */
const stubAccessChangePlan = {
  planId: '',
  state: 'proposed' as const,
  staleReason: null,
  proposerId: '',
  createdAt: '',
  expiresAt: '',
  reviewUrl: null,
  creationKey: '',
  replay: false,
  digest: '',
  restoreOfOperationId: null,
  execution: null,
  capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false },
  details: null,
};
const stubAccessChangeImpact = {
  complete: true,
  truncated: false,
  unstable: false,
  evaluatedAt: '',
  limits: { activeUsers: 500 as const, policies: 256 as const, pages: 5000 as const, userPolicyPairs: 128000 as const, userPagePairs: 500000 as const },
  counts: {
    usersLosingRead: null,
    usersGainingRead: null,
    usersLosingManage: null,
    policyUserPairsLosingRead: null,
    policyUserPairsGainingRead: null,
    pageUserPairsLosingRead: null,
    pageUserPairsGainingRead: null,
    governedPageCount: null,
    descendantPageCount: null,
    trashPageCount: null,
    draftPageCount: null,
    retainedChildAnchorCount: null,
    affectedPolicyCount: null,
  },
  countsVisibility: 'admin-only' as const,
  blockers: [],
  pages: [],
  hiddenCount: 0,
  displayTruncated: false,
  alreadyManagerlessPolicyIds: [],
};
const accessChangePlanContractApp = new OpenAPIHono()
  .openapi(accessChangePlanRoutes.previewAccessChangeRoute, (c) =>
    c.json(
      {
        command: { kind: 'role.delete' as const, roleId: '' },
        hasChanges: false,
        diff: { kind: 'role' as const, roleId: '', attributes: { before: null, after: null } },
        impact: stubAccessChangeImpact,
        risk: { expands: false, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null },
        approvable: false,
        everyoneRoleId: '',
        roleNames: {},
        userNames: {},
        previewDigest: '',
      },
      200,
    ),
  )
  .openapi(accessChangePlanRoutes.createAccessChangePlanRoute, (c) => c.json(stubAccessChangePlan, 201))
  .openapi(accessChangePlanRoutes.getAccessChangePlanRoute, (c) => c.json(stubAccessChangePlan, 200))
  .openapi(accessChangePlanRoutes.applyAccessChangePlanRoute, (c) => c.json(stubAccessChangePlan, 200));

/** The Web review / approve / resume / reject routes of a plan, on their own chain (TS2589 mitigation, see the file header). */
const accessChangeApprovalContractApp = new OpenAPIHono()
  .openapi(accessChangeApprovalRoutes.reviewAccessChangePlanRoute, (c) =>
    c.json(
      {
        planId: '',
        digest: '',
        reviewId: '',
        reviewDigest: '',
        hasChanges: false,
        diff: { kind: 'role' as const, roleId: '', attributes: { before: null, after: null } },
        impact: stubAccessChangeImpact,
        risk: { expands: false, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null },
        approvable: false,
        everyoneRoleId: '',
        roleNames: {},
        userNames: {},
        requiredAcknowledgements: [],
        validUntil: '',
      },
      200,
    ),
  )
  .openapi(accessChangeApprovalRoutes.approveAccessChangePlanRoute, (c) => c.json(stubAccessChangePlan, 200))
  .openapi(accessChangeApprovalRoutes.resumeAccessChangePlanRoute, (c) => c.json(stubAccessChangePlan, 200))
  .openapi(accessChangeApprovalRoutes.rejectAccessChangePlanRoute, (c) => c.json({ planId: '', state: 'rejected' as const }, 200));

/** The policy restore routes (`/access-change-plans/restore-policy`), on their own chain (TS2589 mitigation, see the file header). */
const accessChangeRestoreContractApp = new OpenAPIHono()
  .openapi(accessChangeRestoreRoutes.previewPolicyRestoreRoute, (c) =>
    c.json(
      {
        command: { kind: 'role.delete' as const, roleId: '' },
        hasChanges: false,
        diff: { kind: 'role' as const, roleId: '', attributes: { before: null, after: null } },
        impact: stubAccessChangeImpact,
        risk: { expands: false, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null },
        approvable: false,
        everyoneRoleId: '',
        roleNames: {},
        userNames: {},
        previewDigest: '',
      },
      200,
    ),
  )
  .openapi(accessChangeRestoreRoutes.createPolicyRestoreRoute, (c) => c.json(stubAccessChangePlan, 201));

/** The read-only Role routes (`/access-roles`), on their own chain (TS2589 mitigation, see the file header). */
const stubAccessRole = {
  id: '',
  displayName: '',
  normalizedName: '',
  description: '',
  color: null,
  order: 0,
  membership: 'explicit' as const,
  protected: false,
  status: 'active' as const,
  memberCount: 0,
  ownership: { kind: 'unowned' as const },
};
const accessRolesContractApp = new OpenAPIHono()
  .openapi(accessRoleRoutes.listAccessRolesRoute, (c) => c.json({ items: [stubAccessRole], next: null }, 200))
  .openapi(accessRoleRoutes.getAccessUserRolesRoute, (c) => c.json({ userId: '', roles: [], implicitRoles: [] }, 200))
  .openapi(accessRoleRoutes.getAccessRoleRoute, (c) => c.json({ role: stubAccessRole }, 200))
  .openapi(accessRoleRoutes.getAccessRoleUsageRoute, (c) => c.json({ items: [], next: null, members: false }, 200))
  .openapi(accessRoleRoutes.listAccessRoleMembersRoute, (c) => c.json({ items: [], next: null }, 200));

/** The caller's own access overview (`/access/me`), on its own chain (TS2589 mitigation, see the file header). */
const selfAccessContractApp = new OpenAPIHono().openapi(selfAccessRoutes.getMyAccessRoute, (c) =>
  c.json(
    {
      authorityMode: 'model' as const,
      roles: [],
      implicitRoles: [],
      root: { scope: 'root' as const, bindings: [], accountLevel: 'none' as const, effectiveLevel: 'none' as const, operations: { createPage: false } },
      policies: [],
      next: null,
    },
    200,
  ),
);

const stubFeed = {
  feed: {
    id: '',
    owner: { id: '', username: '', name: '' },
    name: '',
    description: null,
    visibility: 'private' as const,
    createdAt: '',
    updatedAt: '',
    version: 0,
    definition: { schemaVersion: 1 as const, match: [{ field: 'depth' as const, max: 1 }], sort: { by: 'updatedAt' as const, dir: 'desc' as const } },
  },
};

const stubFeedSchema = {
  schemaVersion: 1 as const,
  description: '',
  sort: { by: 'updatedAt' as const, dir: 'desc' as const },
  limits: {
    maxConditions: 0,
    maxValuesPerCondition: 0,
    maxPathValueLength: 0,
    maxPathSegments: 0,
    maxDepth: 0,
    maxWithinDays: 0,
    maxNameLength: 0,
    maxDescriptionLength: 0,
    maxDefinitionBytes: 0,
    maxTextQueryLength: 0,
    maxFeedsPerOwner: 0,
    maxAudience: 0,
    maxLimit: 0,
    maxCursorLength: 0,
    maxCount: 0,
  },
  withinUnits: [],
  visibility: { values: [], default: 'private' as const, disclosure: '' },
  conditions: [],
  roles: [],
  createdAtMeaning: '',
};

const stubFeedNotification = {
  feedId: '',
  owner: { id: '', name: '' },
  messageLocale: 'en' as const,
  canEdit: false,
  slack: {
    available: false,
    enabled: false,
    channel: null,
    timing: 'daily' as const,
    timeOfDay: '09:00',
    timeZone: 'UTC',
    content: 'title_and_excerpt' as const,
    pageScope: 'everyone' as const,
  },
  crowi: { enabled: false },
};

/** The feed notification routes, on their own chain (TS2589 mitigation, see the file header). */
const feedNotificationContractApp = new OpenAPIHono()
  .openapi(feedNotificationRoutes.getFeedNotificationRoute, (c) => c.json(stubFeedNotification, 200))
  .openapi(feedNotificationRoutes.updateFeedSlackNotificationRoute, (c) => c.json(stubFeedNotification, 200))
  .openapi(feedNotificationRoutes.updateFeedCrowiNotificationRoute, (c) => c.json({ enabled: false }, 200))
  .openapi(feedNotificationRoutes.testFeedSlackNotificationRoute, (c) => c.json({ ok: true as const }, 200))
  .openapi(feedNotificationRoutes.resumeFeedSlackNotificationRoute, (c) => c.json(stubFeedNotification, 200))
  .openapi(feedSlackRoutes.getFeedSlackChannelsRoute, (c) =>
    c.json({ available: false, reason: null, channels: [], truncated: false, privateChannels: 'unavailable' as const }, 200),
  );

/** `/feeds` and the admin feed deletion, on their own chain (TS2589 mitigation, see the file header). */
const feedContractApp = new OpenAPIHono()
  .openapi(feedRoutes.listFeedsRoute, (c) => c.json({ feeds: [] }, 200))
  .openapi(feedRoutes.createFeedRoute, (c) => c.json(stubFeed, 201))
  .openapi(feedRoutes.getFeedSchemaRoute, (c) => c.json(stubFeedSchema, 200))
  .openapi(feedRoutes.previewFeedRoute, (c) => c.json({ items: [] }, 200))
  .openapi(feedRoutes.getFeedRoute, (c) => c.json(stubFeed, 200))
  .openapi(feedRoutes.updateFeedRoute, (c) => c.json(stubFeed, 200))
  .openapi(feedRoutes.deleteFeedRoute, (c) => c.json({ ok: true as const }, 200))
  .openapi(feedRoutes.listFeedItemsRoute, (c) => c.json({ items: [] }, 200))
  .openapi(feedRoutes.getFeedUnreadCountsRoute, (c) => c.json({ counts: [], truncated: false }, 200))
  .openapi(feedRoutes.markFeedReadRoute, (c) => c.json({ results: [] }, 200))
  .openapi(feedRoutes.markFeedReadAllRoute, (c) => c.json({ changes: [], count: 0, truncated: false }, 200))
  .openapi(feedRoutes.undoFeedReadAllRoute, (c) => c.json({ restored: 0 }, 200))
  .openapi(adminFeedRoutes.adminDeleteFeedRoute, (c) => c.json({ ok: true as const }, 200));

/** A reader's read state of one page, on its own chain. */
const pageReadContractApp = new OpenAPIHono()
  .openapi(pageReadRoutes.markPageReadRoute, (c) => c.json({ pageId: '', marked: false, revisionId: null, previousRevisionId: null, readAt: null }, 200))
  .openapi(pageReadRoutes.markPageUnreadRoute, (c) => c.json({ pageId: '', previousRevisionId: null }, 200));

const adminPageDeletionContractApp = new OpenAPIHono()
  .openapi(adminPageDeletionRoutes.listPageDeletionsRoute, (c) => c.json({ records: [] }, 200))
  .openapi(adminPageDeletionRoutes.getPageDeletionsByPathRoute, (c) => c.json({ records: [] }, 200))
  .openapi(adminPageDeletionRoutes.erasePageDeletionRoute, (c) => c.json({ deletedCount: 0 }, 200));

/** `admin.ai-integrations` — 7 routes, on their own chain (TS2589 mitigation, see the file header). */
const stubAiIntegrationSettings = { policy: { enabled: false, allowedHosts: [], scopeCap: 'read_write' as const }, revision: '', endpoints: null };

const adminAiIntegrationsContractApp = new OpenAPIHono()
  .openapi(adminAiIntegrationsRoutes.getAiIntegrationSettingsRoute, (c) => c.json(stubAiIntegrationSettings, 200))
  .openapi(adminAiIntegrationsRoutes.updateAiIntegrationPolicyRoute, (c) => c.json(stubAiIntegrationSettings, 200))
  .openapi(adminAiIntegrationsRoutes.listAiIntegrationClientsRoute, (c) => c.json({ clients: [], truncated: false }, 200))
  .openapi(adminAiIntegrationsRoutes.revokeAiIntegrationClientRoute, (c) => c.json({ clientId: '', status: 'revoked' as const }, 200))
  .openapi(adminAiIntegrationsRoutes.listAiIntegrationConnectionsRoute, (c) => c.json({ connections: [], truncated: false }, 200));

/** `POST /auth/two-factor/verify`, on its own chain (TS2589 mitigation, see the file header). */
const twoFactorContractApp = new OpenAPIHono().openapi(twoFactorRoutes.twoFactorVerifyRoute, (c) => c.json(stubTokens, 200));

/** `/me/two-factor*`, on its own chain (same TS2589 mitigation). */
const meTwoFactorContractApp = new OpenAPIHono()
  .openapi(meTwoFactorRoutes.getTwoFactorStatusRoute, (c) =>
    c.json(
      {
        enabled: false,
        enabledAt: null,
        backupCodesRemaining: 0,
        backupCodesConfirmed: false,
        hasPassword: true,
        encryptionAvailable: true,
        required: false,
        setupRequired: false,
      },
      200,
    ),
  )
  .openapi(meTwoFactorRoutes.startTwoFactorSetupRoute, (c) => c.json({ otpauthUri: '', manualEntrySecret: '', expiresAt: '' }, 200))
  .openapi(meTwoFactorRoutes.confirmTwoFactorSetupRoute, (c) => c.json({ ...stubTokens, backupCodes: [], backupCodesGeneratedAt: '' }, 200))
  .openapi(meTwoFactorRoutes.acknowledgeBackupCodesRoute, (c) => c.json({ backupCodesConfirmed: true }, 200))
  .openapi(meTwoFactorRoutes.regenerateBackupCodesRoute, (c) => c.json({ ...stubTokens, backupCodes: [], backupCodesGeneratedAt: '' }, 200))
  .openapi(meTwoFactorRoutes.disableTwoFactorRoute, (c) => c.json({ disabled: true as const }, 200));

/** `/auth/passkeys/*` and `/me/passkeys*`, on their own chain (same TS2589 mitigation). */
const stubPasskeyOptions = { challengeToken: '', expiresIn: 0, options: { challenge: '' } };
const stubPasskeySummary = { id: '', name: '', rpId: '', usableHere: true, createdAt: '', lastUsedAt: null };

const passkeyContractApp = new OpenAPIHono()
  .openapi(passkeyRoutes.passkeyCapabilityRoute, (c) => c.json({ available: true as const, rpId: '', origin: '' }, 200))
  .openapi(passkeyRoutes.passkeyOptionsRoute, (c) => c.json(stubPasskeyOptions, 200))
  .openapi(passkeyRoutes.passkeyVerifyRoute, (c) => c.json(stubTokens, 200))
  .openapi(passkeyRoutes.passkeyStatusRoute, (c) =>
    c.json({ capability: { available: true as const, rpId: '', origin: '' }, passkeys: [], hasPassword: true, totpEnabled: false }, 200),
  )
  .openapi(passkeyRoutes.passkeyRegistrationStartRoute, (c) => c.json({ intentToken: '', expiresIn: 0, proofOptions: null, totpEnabled: false }, 200))
  .openapi(passkeyRoutes.passkeyRegistrationAuthorizeRoute, (c) =>
    c.json(
      { authorization: '', expiresIn: 0, options: { rp: { name: '' }, user: { id: '', name: '', displayName: '' }, challenge: '', pubKeyCredParams: [] } },
      200,
    ),
  )
  .openapi(passkeyRoutes.passkeyRegistrationFinishRoute, (c) => c.json({ ...stubTokens, passkeys: [] }, 200))
  .openapi(passkeyRoutes.passkeyRegistrationCancelRoute, (c) => c.body(null, 204))
  .openapi(passkeyRoutes.passkeyRenameRoute, (c) => c.json(stubPasskeySummary, 200))
  .openapi(passkeyRoutes.passkeyRemoveRoute, (c) => c.json({ ...stubTokens, passkeys: [] }, 200));

/**
 * OAuth 2.0 authorization-server endpoints (RFC-0010 Phase 3) plus the
 * self-service OAuth session list/revoke endpoints — 12 routes. Kept on
 * its own chain (rather than extended onto the near-full
 * `appAuthMeUserChain`) to stay well under TS's instantiation-depth
 * ceiling, per the TS2589 mitigation documented in this file's header.
 */
const oauthContractApp = new OpenAPIHono()
  .openapi(oauthRoutes.authorizeContextRoute, (c) => c.json(stubAuthorizeContext, 200))
  .openapi(oauthRoutes.authorizeRoute, (c) => c.json(stubAuthorize, 200))
  .openapi(oauthRoutes.authorizeDenyRoute, (c) => c.json(stubAuthorize, 200))
  .openapi(oauthRoutes.tokenRoute, (c) => c.json(stubToken, 200))
  .openapi(oauthRoutes.revokeRoute, (c) => c.json(stubRevoke, 200))
  .openapi(oauthRoutes.discoveryRoute, (c) => c.json(stubDiscovery, 200))
  .openapi(oauthRoutes.protectedResourceMetadataRoute, (c) => c.json(stubProtectedResourceMetadata, 200))
  .openapi(oauthRoutes.deviceAuthorizeRoute, (c) => c.json(stubDeviceAuthorize, 200))
  .openapi(oauthRoutes.deviceInfoRoute, (c) => c.json(stubDeviceInfo, 200))
  .openapi(oauthRoutes.deviceVerifyRoute, (c) => c.json(stubDeviceVerify, 200))
  .openapi(oauthSessionRoutes.listOAuthSessionsRoute, (c) => c.json({ oauthSessions: [] } satisfies ListOAuthSessionsResponse, 200))
  .openapi(mcpConnectionRoutes.getMcpConnectionRoute, (c) => c.json({ scopeCap: 'read_write', externalHosts: [] } satisfies McpConnectionResponse, 200))
  .openapi(oauthSessionRoutes.deleteOAuthSessionRoute, (c) =>
    c.json(
      {
        id: '',
        clientId: '',
        clientName: '',
        scopes: [],
        authorizedAt: '',
        lastRefreshedAt: '',
        expiresAt: '',
        resource: null,
        external: false,
        clientHost: null,
        clientStatus: null,
        blockedByPolicy: false,
      } satisfies OAuthSession,
      200,
    ),
  );

/**
 * Federated (OAuth2/OIDC) sign-in flow skeleton (RFC-0014 phase 1) — 4
 * routes. Kept on its own chain (same TS2589 mitigation as `oauthContractApp`)
 * rather than folded into `appAuthMeUserChain`. `start` / `callback` are
 * real top-level-navigation redirects (no JSON body) — `c.redirect(...)`
 * type-checks against the route's typed-response union because at least
 * one declared status (`302`) carries no `content` (see the contract file
 * header for why).
 */
const federatedAuthContractApp = new OpenAPIHono()
  .openapi(federatedAuthRoutes.listFederatedProvidersRoute, (c) => c.json(stubProviderList, 200))
  .openapi(federatedAuthRoutes.startFederatedProviderRoute, (c) => c.redirect('', 302))
  .openapi(federatedAuthRoutes.callbackFederatedProviderRoute, (c) => c.redirect('', 302))
  .openapi(federatedAuthRoutes.federatedHandoffRoute, (c) => c.json(stubTokens, 200))
  .openapi(federatedAuthRoutes.listLinkedAuthProvidersRoute, (c) => c.json({ identities: [] }, 200))
  .openapi(federatedAuthRoutes.startProviderLinkRoute, (c) => c.json({ authorizationUrl: '' }, 200))
  .openapi(federatedAuthRoutes.getProviderLinkCompletionRoute, (c) => c.json({ provider: '' }, 200))
  .openapi(federatedAuthRoutes.completeProviderLinkRoute, (c) => c.json({ result: 'linked' as const }, 200))
  .openapi(federatedAuthRoutes.unlinkAuthProviderRoute, (c) => c.body(null, 204));

/**
 * Federated registration screen + JIT provisioning (RFC-0014 phase 2) — 3
 * routes. Own chain for the same TS2589 mitigation as `oauthContractApp` /
 * `federatedAuthContractApp`.
 */
const federatedRegistrationContractApp = new OpenAPIHono()
  .openapi(federatedRegistrationRoutes.getFederatedRegistrationRoute, (c) => c.json(stubFederatedRegistrationSnapshot, 200))
  .openapi(federatedRegistrationRoutes.submitFederatedRegistrationRoute, (c) => c.json({ status: 'approval_required' as const }, 200))
  .openapi(federatedRegistrationRoutes.logoutFederatedRegistrationRoute, (c) => c.body(null, 204));

/**
 * Per-chain type aliases. These are **exported** so the dts bundler
 * (tsup) keeps them as named declarations in `dist/index.d.ts`; if we
 * referenced the `const` chain variables via `typeof` from inside
 * `CrowiApiClient` without exporting them, tsup would inline the
 * declarations and skip emitting `bookmarkBacklinkCommentRevisionChain`
 * etc., causing downstream consumers to see `any` for those summands
 * of the intersection.
 *
 * Each alias resolves to an `OpenAPIHono<Env, RoutesSchema>` shape
 * carrying every route in that chain's `.openapi(...)` calls.
 */
export type AppAuthMeUserChain = typeof appAuthMeUserChain;
export type BookmarkBacklinkCommentRevisionChain = typeof bookmarkBacklinkCommentRevisionChain;
export type PageChain = typeof pageChain;
export type BatchMoveContractApp = typeof batchMoveChain;
export type LateContractApp = typeof lateContractApp;
export type AdminSettingsContractApp = typeof adminSettingsContractApp;
export type AdminUsersPluginsContractApp = typeof adminUsersPluginsContractApp;
export type AdminAuthProvidersContractApp = typeof adminAuthProvidersContractApp;
export type AdminPageDeletionContractApp = typeof adminPageDeletionContractApp;
export type AdminAiIntegrationsContractApp = typeof adminAiIntegrationsContractApp;
export type PageAccessContractApp = typeof pageAccessContractApp;
export type AccessChangePlanContractApp = typeof accessChangePlanContractApp;
export type AccessChangeApprovalContractApp = typeof accessChangeApprovalContractApp;
export type AccessChangeRestoreContractApp = typeof accessChangeRestoreContractApp;
export type AccessRolesContractApp = typeof accessRolesContractApp;
export type SelfAccessContractApp = typeof selfAccessContractApp;
export type FeedContractApp = typeof feedContractApp;
export type FeedNotificationContractApp = typeof feedNotificationContractApp;
export type PageReadContractApp = typeof pageReadContractApp;
export type AdminAuthorizationContractApp = typeof adminAuthorizationContractApp;
export type OAuthContractApp = typeof oauthContractApp;
export type TwoFactorContractApp = typeof twoFactorContractApp;
export type MeTwoFactorContractApp = typeof meTwoFactorContractApp;
export type PasskeyContractApp = typeof passkeyContractApp;
export type FederatedAuthContractApp = typeof federatedAuthContractApp;
export type FederatedRegistrationContractApp = typeof federatedRegistrationContractApp;

/**
 * Default request init applied to every call unless the caller overrides
 * it. The `headers` shape matches Hono's `hc` (a plain record / async
 * supplier of one); `fetch` matches the fetch spec exactly.
 */
export interface ClientOptions {
  /** Extra default headers (e.g. `Authorization: Bearer ...`). */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /**
   * Pluggable fetch implementation (used by the web app to inject the
   * refresh-token loop). Defaults to the global `fetch`.
   */
  fetch?: typeof fetch;
}

/**
 * Inferred proxy type for the typed Hono client. Built as an
 * intersection of one `hc<ChainType>` return type per sub-chain so
 * TypeScript evaluates `Client<T, Prefix>` separately for each summand
 * — avoiding the TS2589 instantiation-depth blow-up that the previous
 * single-chain layout triggered at 90+ chained `.openapi(...)` calls.
 *
 * The runtime needs only **one** `hc(...)` call because the Hono client
 * is a path-traversal `Proxy`: it lazily reflects whatever property
 * chain the caller dots into. The actual route dispatch happens on the
 * server, so the proxy's runtime behaviour is identical regardless of
 * which chain type we hand `hc`. We hand it one chain
 * (`AppAuthMeUserChain`, arbitrarily — any of the seven would do) and
 * then assert the returned proxy as the full intersection below.
 */
export type CrowiApiClient = ReturnType<typeof hc<AppAuthMeUserChain>> &
  ReturnType<typeof hc<BookmarkBacklinkCommentRevisionChain>> &
  ReturnType<typeof hc<PageChain>> &
  ReturnType<typeof hc<BatchMoveContractApp>> &
  ReturnType<typeof hc<LateContractApp>> &
  ReturnType<typeof hc<AdminSettingsContractApp>> &
  ReturnType<typeof hc<AdminUsersPluginsContractApp>> &
  ReturnType<typeof hc<AdminAuthProvidersContractApp>> &
  ReturnType<typeof hc<AdminPageDeletionContractApp>> &
  ReturnType<typeof hc<AdminAiIntegrationsContractApp>> &
  ReturnType<typeof hc<PageAccessContractApp>> &
  ReturnType<typeof hc<AccessChangePlanContractApp>> &
  ReturnType<typeof hc<AccessChangeApprovalContractApp>> &
  ReturnType<typeof hc<AccessChangeRestoreContractApp>> &
  ReturnType<typeof hc<AccessRolesContractApp>> &
  ReturnType<typeof hc<SelfAccessContractApp>> &
  ReturnType<typeof hc<FeedContractApp>> &
  ReturnType<typeof hc<FeedNotificationContractApp>> &
  ReturnType<typeof hc<PageReadContractApp>> &
  ReturnType<typeof hc<AdminAuthorizationContractApp>> &
  ReturnType<typeof hc<OAuthContractApp>> &
  ReturnType<typeof hc<TwoFactorContractApp>> &
  ReturnType<typeof hc<MeTwoFactorContractApp>> &
  ReturnType<typeof hc<PasskeyContractApp>> &
  ReturnType<typeof hc<FederatedAuthContractApp>> &
  ReturnType<typeof hc<FederatedRegistrationContractApp>>;

/**
 * Build a typed Hono client against the contract chain. Constructs a
 * single Hono `hc(...)` proxy and re-types it as the multi-chain
 * intersection `CrowiApiClient` (see above for the runtime/type
 * disconnect rationale).
 */
export const createClient = (baseUrl: string, options: ClientOptions = {}): CrowiApiClient =>
  hc<AppAuthMeUserChain>(baseUrl, {
    headers: options.headers,
    fetch: options.fetch,
  }) as unknown as CrowiApiClient;
