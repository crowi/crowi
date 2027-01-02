/**
 * @crowi/plugin-api — type-only contract for Crowi 2.0 plugins.
 *
 * Plugins author against this package. The runtime (@crowi/server) loads
 * plugins listed in `crowi.config.json`, calls each plugin's
 * `register*` callbacks, and routes all the side effects (storage,
 * search, auth, notifications) through the typed registries declared
 * here.
 *
 * For the design rationale see `docs/rfcs/0001-plugin-architecture.md`
 * in the Crowi monorepo.
 */

export type { AppInfo, PageAccessAccessor, PageMetadataAccessor, PluginContext, PluginLogger, StateCell } from './context';
export { CONFIG_VERIFICATION_KEY_PREFIX } from './config-verification';
export type {
  PluginConfigVerificationOptions,
  PluginConfigVerificationResult,
  PluginConfigVerificationSnapshot,
  ReadonlyDeep,
  VerificationFailureReason,
} from './config-verification';
export type { EventBus, PluginEvents } from './events';
export { escapeHtml } from './html';
export type { CrowiPlugin, PluginConfigAtomicGroup, PluginReadinessDeclaration } from './plugin';

// The source importer contract (`CrowiPlugin.importer`). Types only: an adapter
// that needs the runtime errors or helpers depends on `@crowi/import-contract`.
export type {
  AttachmentRecord,
  BlobDescriptor,
  BodyLocation,
  BundleRef,
  BundleSource,
  CheckpointSupport,
  Coverage,
  DiagnosticId,
  HistoricalRevisionAccess,
  HistoryAccess,
  HistoryCoverage,
  HistoryOrder,
  ImportBlobInput,
  ImportCapabilities,
  ImportCapability,
  ImportConvertCategory,
  ImportConvertResult,
  ImportJsonType,
  ImportObservationEvent,
  ImportObservationVocabulary,
  ImportObserve,
  ImportObservedPhase,
  ImportRequestFailureReason,
  ImportRetryCause,
  ImportShapeProblem,
  ImportCheckpoint,
  ImportCheckpointAck,
  ImportCheckpointClaims,
  ImportCheckpointInvalidError,
  ImportCheckpointState,
  ImportCheckRequest,
  ImportCheckResult,
  ImportCredentialProvider,
  ImportDiagnostic,
  ImportExpectedAccess,
  ImportInputKind,
  ImportInputRef,
  ImportLimits,
  ImportNotification,
  ImportPermissionBinding,
  ImportPermissionLevel,
  ImportReadRequest,
  ImportReadResult,
  ImportRecord,
  ImportSink,
  ImportSourceFailureCode,
  ImportSourceFailureError,
  JsonValue,
  LinkClassification,
  LinkDestination,
  LinkRecord,
  PageRecord,
  PersonRecord,
  PolicyRecord,
  RevisionRecord,
  RoleMembershipRecord,
  RoleRecord,
  SnapshotConsistency,
  SourceRef,
} from '@crowi/import-contract';

export type {
  AuthDriver,
  AuthDriverKind,
  AuthProfile,
  AuthProfileInspection,
  AuthRegistry,
  AuthVerifyResult,
  CreateOAuth2DriverOptions,
  CreateOidcDriverOptions,
  CredentialAuthDriver,
  CredentialField,
  ExternalDirectoryFailureReason,
  ExternalGroupRole,
  ExternalMemberDirectory,
  ExternalMemberLookup,
  ExternalRoleListResult,
  OAuth2AuthDriver,
  OAuthClientConfig,
  OAuthTokens,
  OidcAuthDriver,
} from './registries/auth';
export { createOAuth2Driver, createOidcDriver } from './registries/auth';
export type { EmailMessage, MailSender, MailSenderRegistry } from './registries/mail';
export type { NotificationPayload, NotifierDriver, NotifierRegistry } from './registries/notifier';
export type {
  FeedDigest,
  FeedDigestDestination,
  FeedDigestDriver,
  FeedDigestFailureCode,
  FeedDigestItem,
  FeedDigestLocale,
  FeedDigestRegistry,
  FeedDigestSendResult,
} from './registries/feed-digest';
export type {
  FeedChannel,
  FeedChannelDirectory,
  FeedChannelInspectResult,
  FeedChannelListResult,
  FeedChannelPrivateChannels,
  FeedChannelRegistry,
  FeedChannelResolveResult,
} from './registries/feed-channel';
export type {
  SearchableDoc,
  SearchDriver,
  SearchDriverCapabilities,
  SearchPosition,
  SearchRebuildOptions,
  SearchHit,
  SearchHits,
  SearchPageType,
  SearchAuthorizationFilter,
  SearchQuery,
  SearchQueryGrants,
  SearchQueryViewer,
  SearchRegistry,
} from './registries/search';
export type { StorageByteRange, StorageDriver, StoragePutMeta, StoragePutResult, StorageReadSnapshot, StorageRegistry } from './registries/storage';
export type {
  AdmissionControlConfig,
  AuthContext,
  CacheEntry,
  CacheKey,
  CacheStorage,
  CodeBlockInfo,
  CodeBlockRenderer,
  EmbedFragment,
  EmbedInput,
  EmbedRenderer,
  InlineExpansion,
  NodeRenderer,
  RenderActor,
  RenderContext,
  RenderError,
  RendererRegistry,
  RenderPhase,
  RenderResult,
  Reservation,
  ScopedCacheStorage,
  StructuredRenderPayload,
  UrlInlineExpansionRule,
} from './renderer';
export type { PluginRouteHandler, PluginRouteMethod, PluginRouteOptions, PluginRouterScope } from './routes';
export {
  ACTION_FIELD_MARKER,
  EXTERNAL_ROLES_FIELD_MARKER,
  getActionAnnotation,
  getExternalRolesAnnotation,
  isSensitiveField,
  SENSITIVE_FIELD_MARKER,
} from './schema-markers';
export { extractSvgDimensions, sanitizeSvg } from './svg';
export type { SanitizeSvgPolicy, SanitizeSvgResult } from './svg';
