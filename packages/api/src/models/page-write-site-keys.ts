/**
 * The keys of the Page write sites that reach the Page collection through a
 * sanctioned writer, and the update shape each key may issue. This module has
 * no imports on purpose: both the registry (`service/page-access/page-write-registry.ts`)
 * and the writer (`page-write-site.ts`) read the same data, and neither may
 * pull the other, or the models, into its import graph through here.
 */

/**
 * One key per file that writes the Page collection through `acquirePageWriteSite`.
 * The key names the file (relative to `packages/api/src`) and the symbol that owns the
 * terminal write; a file that shares one writer between two terminal writes
 * (`content-sequence.ts`, `clearPageAccessTransition` / `repairTerminalPageTransition`) has one key.
 */
export type PageWriteSiteKey =
  | 'service/page-access/page-transition.ts#setPageAccessTransition'
  | 'service/page-access/page-transition.ts#writePageUnderAccessTransition'
  | 'service/page-access/page-transition.ts#clearPageAccessTransition'
  | 'service/page-history/page-event-command.ts#runPageEventCommand:event'
  | 'service/page-history/page-event-command.ts#runPageEventCommand:noEvent'
  | 'service/page-history/materialize.ts#drainPendingHistoryEntry'
  | 'service/page-history/transition.ts#enterTransition'
  | 'service/page-history/content-sequence.ts#allocateContentSequence'
  | 'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage'
  | 'service/page-access/mutation-operations.ts#commitLinkClaimPage'
  | 'service/page-history/repair.ts#commitRepairSequenceClaim'
  | 'service/page-history/repair.ts#restoreDemotedPage'
  | 'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation'
  | 'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation'
  | 'service/page-access/hierarchy-operations.ts#markRedirectStub'
  | 'service/page-access/user-home-rollout.ts#repointUserHomeStubs'
  | 'collab/persistence.ts#commitCollabCheckpoint'
  | 'collab/persistence.ts#commitCollabPointer'
  | 'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition'
  | 'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker'
  | 'migration/migrations/page-status-default.ts#pageStatusDefault'
  | 'migration/migrations/collab-lifecycle-version.ts#collabLifecycleVersion'
  | 'migration/migrations/relocate-reserved-api-paths.ts#relocateReservedApiPaths'
  | 'migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations'
  | 'util/dedup-users.ts#reassignPageUserReferences'
  | 'service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess'
  | 'service/page-access/hierarchy-creation.ts#publishHierarchyCreation'
  | 'service/page-history/deletion.ts#deletePageWithMode'
  | 'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer';

/**
 * The key of the plugin metadata writer. It is not a profile row: its one field is derived from the plugin's opaque
 * namespace at write time, and the writer accepts no field name from its caller.
 */
export type PluginMetadataSiteKey = 'service/page-access/plugin-page-metadata.ts#pluginPageMetadata';

/**
 * The operators a write may use and, per operator, the fields it may name. `deleteOne` is not an update operator: a
 * profile that declares it may only delete one exact row (`SanctionedPageWriter.deleteOne`) and names no update.
 */
export interface PageWriteSiteProfile {
  readonly $set?: readonly string[];
  readonly $unset?: readonly string[];
  readonly $inc?: readonly string[];
  readonly deleteOne?: 'exact-identity';
}

/**
 * The exact update shape of every site. `satisfies` ties the table to the key
 * union, so adding a key without a profile (or the reverse) does not compile.
 */
export const PAGE_WRITE_SITE_PROFILES = {
  'service/page-access/page-transition.ts#setPageAccessTransition': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  'service/page-access/page-transition.ts#writePageUnderAccessTransition': {
    $set: ['effectiveAccessPolicyId', 'authorizationPath', 'status', 'path'],
  },
  'service/page-access/page-transition.ts#clearPageAccessTransition': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  // `accessPolicyTransition` / `accessGeneration` only for a command that releases its own marker in the same write.
  'service/page-history/page-event-command.ts#runPageEventCommand:event': {
    $set: ['grant', 'grantedUsers', 'status', 'historyTransition', 'historySequence', 'pendingHistoryEntry', 'accessPolicyTransition', 'accessGeneration'],
  },
  'service/page-history/page-event-command.ts#runPageEventCommand:noEvent': {
    $set: ['grant', 'grantedUsers', 'status', 'historyTransition', 'accessPolicyTransition', 'accessGeneration'],
  },
  'service/page-history/materialize.ts#drainPendingHistoryEntry': {
    $unset: ['pendingHistoryEntry'],
  },
  // The history move's claim ($inc of the epoch; a trash or restore also drops the Yjs checkpoint in the same write)
  // and the joint move under a path operation's own marker (the final path, status and pointer with the epoch at its
  // sealed base + 1).
  'service/page-history/transition.ts#enterTransition': {
    $set: ['path', 'status', 'historyTransition', 'effectiveAccessPolicyId', 'authorizationPath', 'collabLifecycleVersion', 'yjsState', 'yjsCheckpointAt'],
    $inc: ['collabLifecycleVersion'],
  },
  'service/page-history/content-sequence.ts#allocateContentSequence': {
    $set: ['historySequence', 'historyTracking', 'pendingHistoryEntry'],
  },
  // The quiet maintenance rewrite: the lifecycle-owner content fields of the maintenance-rewrite profile, no timestamps.
  'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage': {
    $set: ['revision', 'currentRevision', 'contentType', 'yjsState', 'yjsCheckpointAt', 'collabLifecycleVersion'],
  },
  // The link claim's Page write: the whole canonical `grantedUsers` array, never an array atomic.
  'service/page-access/mutation-operations.ts#commitLinkClaimPage': {
    $set: ['grantedUsers'],
  },
  // The repair scan's sequence claim for a reachable, canonical Revision.
  'service/page-history/repair.ts#commitRepairSequenceClaim': {
    $set: ['historySequence', 'pendingHistoryEntry'],
  },
  // The repair scan's restore of a Page a stale document save demoted: the tracking state and its counter only.
  'service/page-history/repair.ts#restoreDemotedPage': {
    $set: ['historySequence', 'historyTracking'],
  },
  // A topology fencing a prepared creation it reached: the next generation and the fencing operation, nothing else.
  'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation': {
    $set: ['accessGeneration', 'creationReceipt.lastFencedBy'],
  },
  // The author's (or an administrator's) cancel of a prepared creation: the cancelled receipt and the next generation.
  'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation': {
    $set: ['creationReceipt.state', 'accessGeneration'],
  },
  // A hard delete hides every redirect stub it removes under its own marker before it removes any, and gives the
  // marker back on a stub it never removed: the marker and its generation, pinned to the stub's sealed identity.
  'service/page-access/hierarchy-operations.ts#markRedirectStub': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  // A user page's redirect stub moved from the root to the page's own policy, pinned to the stub's pointer at the root.
  'service/page-access/user-home-rollout.ts#repointUserHomeStubs': {
    $set: ['effectiveAccessPolicyId'],
  },
  // The collab checkpoint: a maintenance write of exactly the two Yjs fields, pinned to its base and the stored bytes.
  'collab/persistence.ts#commitCollabCheckpoint': {
    $set: ['yjsState', 'yjsCheckpointAt'],
  },
  // The collab save's pointer: both pointers, the kind hint and the timestamps; never the epoch.
  'collab/persistence.ts#commitCollabPointer': {
    $set: ['revision', 'currentRevision', 'contentType', 'lastUpdateUser', 'updatedAt'],
  },
  // A maintenance repair's write of a diverged Page to its operation's fixed final, under that operation's own marker.
  'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition': {
    $set: ['effectiveAccessPolicyId', 'authorizationPath', 'path', 'status'],
  },
  // A maintenance repair taking over an orphan or unknown marker: its own marker and the next generation, nothing else.
  'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker': {
    $set: ['accessPolicyTransition', 'accessGeneration'],
  },
  // The status boot migration: one published status per row whose status is still unset.
  'migration/migrations/page-status-default.ts#pageStatusDefault': {
    $set: ['status'],
  },
  // The epoch boot migration: the epoch of a row that has none yet, never a reset of one that has.
  'migration/migrations/collab-lifecycle-version.ts#collabLifecycleVersion': {
    $set: ['collabLifecycleVersion'],
  },
  // The reserved-path relocation: the new path of one Page, pinned to the path it was read at.
  'migration/migrations/relocate-reserved-api-paths.ts#relocateReservedApiPaths': {
    $set: ['path'],
  },
  // The relation migration's last stage: the v1 relation arrays of one Page, pinned to the values it copied.
  'migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations': {
    $unset: ['liker', 'seenUsers'],
  },
  // The user dedup's Page references: the finite table of user-valued Page fields, each replaced whole per row.
  'util/dedup-users.ts#reassignPageUserReferences': {
    $set: ['creator', 'lastUpdateUser', 'grantedUsers', 'liker', 'seenUsers'],
  },
  // The legacy ACL backfill: the Page's pointer, its authorization path and its generation, nothing else.
  'service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess': {
    $set: ['effectiveAccessPolicyId', 'authorizationPath', 'accessGeneration'],
  },
  // A creation's publication: the one exact compare-and-set that moves the Page from its internal path to the
  // requested one with its seed, first pointer, initial visibility, next generation and cleared creation marker.
  'service/page-access/hierarchy-creation.ts#publishHierarchyCreation': {
    $set: [
      'path',
      'effectiveAccessPolicyId',
      'authorizationPath',
      'revision',
      'contentType',
      'grant',
      'grantedUsers',
      'lastUpdateUser',
      'updatedAt',
      'accessGeneration',
      'accessPolicyTransition',
      'creationReceipt.state',
    ],
  },
  // The hard delete of one exact row: by its id with both transitions pinned (null, or the joint operation's own marker).
  'service/page-history/deletion.ts#deletePageWithMode': {
    deleteOne: 'exact-identity',
  },
  // A data import's later version: the pointer and the attribution of that version, never the epoch or the Yjs fields.
  'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer': {
    $set: ['revision', 'contentType', 'lastUpdateUser', 'updatedAt'],
  },
} as const satisfies Record<PageWriteSiteKey, PageWriteSiteProfile>;
