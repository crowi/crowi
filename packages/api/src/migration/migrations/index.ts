import type { MigrationDefinition } from '../types';
import { activityUniqueIndexRekey } from './activity-unique-index-rekey';
import { apiCredentialVersion } from './api-credential-version';
import { enableModelAuthority, enablePageMarkerProducers, enableRevisionStaging } from './authorization-activation';
import { authorizationBackfill, authorizationCompare, authorizationCutover, authorizationFreeze, authorizationPrepareCutover } from './authorization-cutover';
import { collabLifecycleVersion } from './collab-lifecycle-version';
import { filesUrlToAttachments } from './files-url-to-attachments';
import { importInstallationId } from './import-installation-id';
import { oauthClientSourceStatus } from './oauth-client-source-status';
import { oauthTokenFamilyId } from './oauth-token-family-id';
import { pageLikerSeenUsersToRelations } from './page-liker-seenusers-to-relations';
import { pageStatusDefault } from './page-status-default';
import { relocateReservedApiPaths } from './relocate-reserved-api-paths';
import { revisionPageRefBackfill } from './revision-page-ref-backfill';
import { revisionsSchemaUnify } from './revisions-schema-unify';
import { userMfaState } from './user-mfa-state';
import { userPasskeyIndexes } from './user-passkey-indexes';
import { userUniquePrepare } from './user-unique-prepare';
import { wikilinkFormat } from './wikilink-format';
import { wikilinkHtmlRecover } from './wikilink-html-recover';

/**
 * RFC-0008 §5.5 — the migration barrel.
 *
 * Every migration module under `packages/api/src/migration/migrations/`
 * exports a `MigrationDefinition` (built with `defineMigration`). They are
 * collected here into a flat array that `registry.ts` reads at startup,
 * then orders by version range + `order`.
 *
 * Every phase appends its definition here.
 */
export const allMigrations: MigrationDefinition[] = [
  pageStatusDefault, // phase 2 (boot)
  wikilinkFormat, // phase 3 (preflight)
  userUniquePrepare, // phase 5 (preflight)
  revisionsSchemaUnify, // phase 6 (boot — RFC-classified preflight, see migration JSDoc)
  relocateReservedApiPaths, // fix/mcp-endpoint (preflight) — v2 /api namespace reservation
  filesUrlToAttachments, // feature-migration-files-url-rewrite (preflight) — v1 /files/<id> body rewrite (independent regex from wikilink-format/html-tag-fixes)
  wikilinkHtmlRecover, // migration-html-tag-fixes (preflight) — recover </font> etc. corrupted by wikilink-format
  collabLifecycleVersion, // feature-collab-invalidate-on-rename-delete (boot) — RFC-0017 Phase 1 backfill
  revisionPageRefBackfill, // feature-revision-page-ref (boot — see migration JSDoc for the layer-deviation rationale) — DC-5 Revision.page backfill
  oauthTokenFamilyId, // feature-oauth-token-family-id (boot) — revoke family-less refresh tokens
  pageLikerSeenUsersToRelations, // feature-page-relations-cutover (preflight, blocking) — pages.liker/seenUsers -> likes/seens
  enableRevisionStaging, // feature-rbac activation gate (preflight, explicit --id only)
  enablePageMarkerProducers, // feature-rbac activation gate (preflight, explicit --id only)
  enableModelAuthority, // feature-rbac activation gate (preflight, explicit --id only)
  authorizationBackfill, // feature-rbac cutover (preflight, explicit --id only)
  authorizationCompare, // feature-rbac cutover (preflight, explicit --id only)
  authorizationFreeze, // feature-rbac cutover (preflight, explicit --id only)
  authorizationPrepareCutover, // feature-rbac cutover (preflight, explicit --id only)
  authorizationCutover, // feature-rbac cutover (preflight, explicit --id only)
  activityUniqueIndexRekey, // feature-activity-index-rekey (boot)
  oauthClientSourceStatus, // feature-mcp-oauth-client-records (boot) — source / status on existing OAuth clients
  apiCredentialVersion, // feature-api-credential-version (preflight, blocking) — stamp version 1 on users and API credential rows
  userMfaState, // feature-totp-auth-core (boot) — explicit two-factor counters on users that predate them
  userPasskeyIndexes, // feature-passkey-server (boot) — passkey unique indexes and the challenge TTL index
  importInstallationId, // feature-import-target-reads (boot) — the installation id of data import
];
