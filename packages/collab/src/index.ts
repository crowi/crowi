/**
 * `@crowi/collab` — Hocuspocus hooks + save flow for Crowi 2.0
 * realtime collaborative editing (RFC-0003).
 *
 * After RFC-0003 Phase 9 (same-process attach), this package is a
 * pure **library**: it ships the Hocuspocus hook factories, the
 * save flow, the in-memory contributors tracker, the compactor, and
 * the shared TypeScript surfaces. The host api process (`@crowi/api`)
 * builds a `Hocuspocus` engine via `createCollabServer`, wires it to
 * the existing Express http.Server with the `ws` library's
 * `noServer` mode, and supplies a single set of Mongoose models +
 * the wsToken util + the Redis-backed editor cap counter.
 *
 * Earlier phases shipped a standalone CLI (`bin: crowi-collab`) that
 * spawned a dedicated WebSocket process; the CLI is gone — see
 * `packages/api/src/collab/attach.ts` for the integration point.
 */

export { createCollabServer, type CreateCollabServerOptions, type CollabEngine } from './server';
export {
  createInvalidatedPagesStore,
  createPageInvalidator,
  type InvalidatedPagesStore,
  type PageInvalidator,
  type InvalidateReason,
  type InvalidatorInstance,
  type CreatePageInvalidatorOptions,
  INVALIDATED_DOC_BASE,
  DEFAULT_INVALIDATE_GRACE_MS,
} from './invalidation';
export {
  createSaveFlow,
  CollabSaveError,
  type SaveFlow,
  type CreateSaveFlowOptions,
  type CollabSaveErrorCode,
  type ExecuteSaveInput,
  type ExecuteSaveResult,
  type SaveSnapshotInput,
  type SaveSnapshotResult,
} from './save-flow';
export {
  createLiveWriter,
  type LiveWriter,
  type CreateLiveWriterOptions,
  type LiveDocument,
  type LiveWriteInput,
  type LiveWriteResult,
  type LiveWriteNotLiveReason,
} from './live-write';
export { mergeThreeWay, dropsAbsorbedInput, type LiveMergeResult, type LiveTextOp } from './live-merge';
export { createCompactor, type Compactor, type CreateCompactorDeps, type CompactPageResult, type SaveCheckpointOutcome } from './compaction';
export { createContributorsTracker, type ContributorsTracker } from './contributors';
export { createDocBaseRevisionStore, type DocBaseRevisionStore } from './doc-base-revision';
export { type PresenceHooks, noopPresenceHooks } from './presence';
export { CONTENT_FIELD, normalizeBodyNewlines } from './yjs-doc';
export { payloadToUint8Array } from './yjs-payload';

// Hook factories — exported so the host can compose alternate
// pipelines (Phase 9 attach uses `createCollabServer`, but tests and
// future variants may want to wire hooks individually).
export { createOnAuthenticate, createOnTokenSync, type OnAuthenticateDeps, type OnTokenSyncDeps } from './hooks/on-authenticate';
export { createBeforeSync, type BeforeSyncDeps } from './hooks/before-sync';
export { createOnLoadDocument, type OnLoadDocumentDeps, type ForceReloadReason } from './hooks/on-load-document';
export { createOnStoreDocument, type OnStoreDocumentDeps } from './hooks/on-store-document';
export { createOnChange, type OnChangeDeps } from './hooks/on-change';
export { createOnStateless, type OnStatelessDeps } from './hooks/on-stateless';
export { createOnDisconnect, type OnDisconnectDeps } from './hooks/on-disconnect';

// Shared types — the persistence / authorization ports, the hook context and the auxiliary surfaces.
export type {
  CollabRenderer,
  CollabContentSequenceAllocator,
  CollabDraftPublisher,
  CollabAuthorizationPort,
  CollabDecision,
  CollabProbeFacts,
  CollabProbeResult,
  CollabAdmissionFacts,
  CollabCredentialState,
  CollabPersistencePort,
  CollabPageSnapshot,
  CollabJournalRow,
  CollabJournalAppend,
  CollabCheckpointAttempt,
  CollabCheckpointBegin,
  CollabCheckpointCommit,
  CollabSaveAttempt,
  CollabSaveSnapshot,
  CollabSaveBegin,
  CollabPrepareResult,
  CollabEditVia,
  PreparedCollabRevision,
  CollabCommittedSnapshot,
  CollabCommitOutcome,
} from './models';
export { CollabSnapshotConflictError } from './models';
export {
  createCollabAuthorizationRechecker,
  CollabNotAuthorizedError,
  type CollabAuthorizationRechecker,
  type CollabConnectionAccess,
  type CollabAccessSnapshot,
  type CollabCloseReason,
  type CollabTransport,
  type RecheckTarget,
} from './authorization';
export { createDocEpochStore, type DocEpochStore } from './doc-epoch';
export {
  type CollabContext,
  type CollabWsTokenUtil,
  type EditorCapCounter,
  type CollabPageEventPublisher,
  type PageEventName,
  noopEditorCapCounter,
  noopPageEventPublisher,
} from './types';
