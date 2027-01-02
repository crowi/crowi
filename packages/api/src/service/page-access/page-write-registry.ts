import { PAGE_WRITE_SITE_PROFILES, type PageWriteSiteKey, type PluginMetadataSiteKey } from 'src/models/page-write-site-keys';
import { REVISION_READ_SITE_ENTRIES } from './revision-read-registry-data';

/**
 * The typed inventory of everything that writes the Page collection or reads Revisions, and of the
 * commands that reach those writes. It is data plus a few pure functions: it imports neither the
 * operation service, the boundary nor the readiness module, so each of those can read it without a cycle.
 *
 * The inventory is checked against the source by `page-write-registry.test.ts`: the scanner finds every
 * terminal write, model handout, plugin access path and Revision read in the first-party roots, and the
 * discovered set must match this one in both directions. A writer or reader that is added without an entry
 * here, or an entry whose code has gone, fails that test.
 *
 * `landed` says whether the site already goes through its final protocol (the registry never claims a
 * protection the code does not have); `ownerLeaf` names the leaf spec that lands it.
 */

export type PageWriteOwnerLeaf =
  | 'feature-rbac-phase1-authorization-operations'
  | 'feature-rbac-phase1-admin-and-recovery'
  | 'feature-rbac-phase3-mutation-levels'
  | 'feature-rbac-phase4-hierarchy-operations'
  | 'feature-rbac-phase5-realtime-revocation'
  | 'feature-rbac-phase5-recovery-repair'
  | 'feature-rbac-phase6-migration-and-cutover'
  | 'feature-import-page-publication'
  | 'feature-import-ordered-history';

export type PageWriteSiteKind = 'terminal' | 'model-handout' | 'site-writer' | 'access-path';
export type PageWriteReceiverKind = 'model' | 'document' | 'native-collection';
export type PageWriteReachability = 'user' | 'maintenance';
export type PageWriteExpected = 'expected-present' | 'expected-absent';

/** The eight fields whose write can change who may read or reach a Page. */
export const PINNED_PAGE_FIELDS = ['redirectTo', 'effectiveAccessPolicyId', 'accessGeneration', 'path', 'status', 'creator', 'grant', 'grantedUsers'] as const;

export interface PageWriteSite {
  /** `file#symbol:operation` for terminals, `file#symbol` for handouts and access paths, the literal key for site-writers. */
  readonly key: string;
  readonly kind: PageWriteSiteKind;
  /** Repo-relative path of the file that holds the site. */
  readonly file: string;
  readonly symbol: string;
  readonly receiverKind: PageWriteReceiverKind | null;
  readonly operation: string;
  /** The operators and fields of the write as they stand today, when its update is a literal; null for a passthrough update. */
  readonly operators: readonly string[] | null;
  readonly fields: readonly string[] | null;
  /** The update object is built elsewhere (a command profile, a table), so the source cannot state its fields. */
  readonly passthrough?: true;
  /** Whether the write can touch a `PINNED_PAGE_FIELDS` field. Derived for literal updates; fixed to true for document `save()` / `create()`. */
  readonly writesPinnedFields: boolean;
  readonly reachability: PageWriteReachability;
  readonly ownerLeaf: PageWriteOwnerLeaf;
  /** The shape the site takes once its owner lands it. */
  readonly closure: string;
  readonly landed: boolean;
  readonly expected: PageWriteExpected;
  /**
   * For a user-reachable writer of a pinned field: whether every write it issues pins both transition fields null
   * (or the one marker its own operation owns), so a marker producer can never be raced by it. A build declaration
   * the source gate and the writer tests back; absent means not interlocked.
   */
  readonly interlocked?: boolean;
}

const PHASE1_OPS: PageWriteOwnerLeaf = 'feature-rbac-phase1-authorization-operations';
const PHASE3: PageWriteOwnerLeaf = 'feature-rbac-phase3-mutation-levels';
const PHASE4: PageWriteOwnerLeaf = 'feature-rbac-phase4-hierarchy-operations';
const PHASE5: PageWriteOwnerLeaf = 'feature-rbac-phase5-realtime-revocation';
const PHASE5_REPAIR: PageWriteOwnerLeaf = 'feature-rbac-phase5-recovery-repair';
const PHASE6: PageWriteOwnerLeaf = 'feature-rbac-phase6-migration-and-cutover';
const IMPORT_PUBLICATION: PageWriteOwnerLeaf = 'feature-import-page-publication';
const IMPORT_HISTORY: PageWriteOwnerLeaf = 'feature-import-ordered-history';

type Writer = Pick<PageWriteSite, 'key' | 'file' | 'symbol' | 'operation' | 'closure'> & { readonly writesPinnedFields: boolean };

/** A site that writes through a sanctioned writer: landed by construction. */
const siteWriter = (
  key: PageWriteSiteKey | PluginMetadataSiteKey,
  writesPinnedFields: boolean,
  closure: string,
  options: { ownerLeaf?: PageWriteOwnerLeaf; reachability?: PageWriteReachability; interlocked?: boolean } = {},
): PageWriteSite => {
  const [file, symbol] = key.split('#');
  return {
    key,
    kind: 'site-writer',
    file: `packages/api/src/${file}`,
    symbol,
    receiverKind: null,
    operation: 'acquirePageWriteSite',
    operators: null,
    fields: null,
    writesPinnedFields,
    reachability: options.reachability ?? 'user',
    ownerLeaf: options.ownerLeaf ?? PHASE1_OPS,
    closure,
    landed: true,
    expected: 'expected-present',
    ...(options.interlocked === undefined ? {} : { interlocked: options.interlocked }),
  };
};

/** A terminal that is gone: the gate fails if the source brings it back. Landed, because its removal is the closure. */
const tombstone = (site: PageWriteSite, closure: string): PageWriteSite => ({ ...site, closure, landed: true, expected: 'expected-absent' });

const terminal = (
  spec: Writer & {
    receiverKind: PageWriteReceiverKind;
    operators: readonly string[] | null;
    fields: readonly string[] | null;
    passthrough?: true;
    reachability: PageWriteReachability;
    ownerLeaf: PageWriteOwnerLeaf;
    landed?: boolean;
    interlocked?: boolean;
  },
): PageWriteSite => ({ kind: 'terminal', landed: false, expected: 'expected-present', ...spec });

export const PAGE_WRITE_SITES: readonly PageWriteSite[] = [
  // ---- landed by this leaf: sanctioned-writer sites ----
  siteWriter(
    'service/page-access/page-transition.ts#setPageAccessTransition',
    true,
    'marker and accessGeneration N+1 in one literal $set; presence-aware source predicate; marker-null interlock',
    { interlocked: true },
  ),
  siteWriter(
    'service/page-access/page-transition.ts#writePageUnderAccessTransition',
    true,
    'operation id / fence / N+1 pinned; kind-specific source and post-rule final predicate; never changes redirectTo',
    { interlocked: true },
  ),
  siteWriter(
    'service/page-access/page-transition.ts#clearPageAccessTransition',
    true,
    'marker null and accessGeneration N+2 in one literal $set; shared by clearPageAccessTransition and repairTerminalPageTransition',
    { interlocked: true },
  ),
  siteWriter('service/page-history/page-event-command.ts#runPageEventCommand:event', true, 'event terminal CAS; accessPolicyTransition: null in the filter', {
    interlocked: true,
  }),
  siteWriter(
    'service/page-history/page-event-command.ts#runPageEventCommand:noEvent',
    true,
    'untracked / no-event terminal CAS; accessPolicyTransition: null in the filter',
    { interlocked: true },
  ),
  siteWriter('service/page-history/materialize.ts#drainPendingHistoryEntry', false, 'entryId-matched $unset of the outbox slot'),
  siteWriter(
    'service/page-history/transition.ts#enterTransition',
    true,
    '$set path/status/historyTransition (a trash or restore also nulls yjsState / yjsCheckpointAt) + $inc collabLifecycleVersion; accessPolicyTransition: null in the filter',
    { interlocked: true },
  ),
  siteWriter(
    'service/page-history/content-sequence.ts#allocateContentSequence',
    false,
    'outbox-owner-predicated sequence claim; both claims share this writer',
  ),

  // ---- the explicit-update primitive ----
  terminal({
    key: 'packages/api/src/models/page.ts#pushRevision:updateOne',
    file: 'packages/api/src/models/page.ts',
    symbol: 'pushRevision',
    operation: 'updateOne',
    receiverKind: 'model',
    operators: null,
    fields: null,
    passthrough: true,
    // The creation seed writes the initial `grant` / `grantedUsers` the insert already fixed.
    writesPinnedFields: true,
    reachability: 'user',
    ownerLeaf: PHASE1_OPS,
    closure:
      'base-pinned CAS of the user, maintenance or creation-seed context (exact command profile, both transitions null, seeded); a creation publication commits at its own site writer instead; staging, publish and reader reachability under the revision-staging arm',
    landed: true,
    interlocked: true,
  }),

  // ---- phase 3: creation, content and metadata commands ----
  tombstone(
    terminal({
      key: 'packages/api/src/hono/handlers/draft.ts#registerDraftRoutes:create',
      file: 'packages/api/src/hono/handlers/draft.ts',
      symbol: 'registerDraftRoutes',
      operation: 'create',
      receiverKind: 'model',
      operators: null,
      fields: null,
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    'removed: the draft insert is the typed createDraftPage command',
  ),
  terminal({
    key: 'packages/api/src/models/page.ts#createDraftPage:create',
    file: 'packages/api/src/models/page.ts',
    symbol: 'createDraftPage',
    operation: 'create',
    receiverKind: 'model',
    operators: null,
    fields: null,
    writesPinnedFields: true,
    reachability: 'user',
    ownerLeaf: PHASE3,
    closure:
      'typed draft insert with its initial visibility fixed (no public-then-narrow); under page-marker-producers the insert is the hierarchy creation at its internal path under its own creation marker, published by the creation-publication site writer',
    landed: true,
    // The creation marker interlocks the insert: nothing reads, fences or publishes it except its own creation.
    interlocked: true,
  }),
  tombstone(
    terminal({
      key: 'packages/api/src/models/page.ts#findPageByIdForSharedLinkAccess:findOneAndUpdate',
      file: 'packages/api/src/models/page.ts',
      symbol: 'findPageByIdForSharedLinkAccess',
      operation: 'findOneAndUpdate',
      receiverKind: 'model',
      operators: ['$addToSet'],
      fields: ['grantedUsers'],
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    'removed: the claim writes the Page at the mutation operations site in both modes',
  ),
  siteWriter(
    'service/page-access/mutation-operations.ts#commitLinkClaimPage',
    true,
    'marker-less claim-change: the whole canonical grantedUsers array as one literal $set, pinned to grant/status/creator/generation/stored-order array, both transitions null and a seeded pointer',
    { ownerLeaf: PHASE3, interlocked: true },
  ),
  terminal({
    key: 'packages/api/src/models/page.ts#updateCommentCount:updateOne',
    file: 'packages/api/src/models/page.ts',
    symbol: 'updateCommentCount',
    operation: 'updateOne',
    receiverKind: 'model',
    operators: ['$set'],
    fields: ['commentCount'],
    writesPinnedFields: false,
    reachability: 'user',
    ownerLeaf: PHASE3,
    closure: 'profile comment-count: exact $set { commentCount }, no stage, vector or marker',
    landed: true,
  }),
  ...[
    terminal({
      key: 'packages/api/src/plugin/plugin-context.ts#makePageMetadataAccessor.set:updateOne',
      file: 'packages/api/src/plugin/plugin-context.ts',
      symbol: 'makePageMetadataAccessor.set',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: null,
      fields: null,
      passthrough: true,
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    terminal({
      key: 'packages/api/src/plugin/plugin-context.ts#makePageMetadataAccessor.remove:updateOne',
      file: 'packages/api/src/plugin/plugin-context.ts',
      symbol: 'makePageMetadataAccessor.remove',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: null,
      fields: null,
      passthrough: true,
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE3,
      closure: '',
    }),
  ].map((site) => tombstone(site, 'removed: plugin metadata is written by the namespace command')),
  siteWriter(
    'service/page-access/plugin-page-metadata.ts#pluginPageMetadata',
    false,
    'namespace command: one $set / $unset of the metadata field the loaded plugin namespace names; never a caller field',
    { ownerLeaf: PHASE3 },
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/migration/runner.ts#buildContext.invalidateYjsPersistence:updateMany',
      file: 'packages/api/src/migration/runner.ts',
      symbol: 'buildContext.invalidateYjsPersistence',
      operation: 'updateMany',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['yjsState', 'yjsCheckpointAt'],
      writesPinnedFields: false,
      reachability: 'maintenance',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    'removed: the Yjs reset rides the maintenance rewrite of the body',
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/util/replace-url.ts#quietRewrite:save',
      file: 'packages/api/src/util/replace-url.ts',
      symbol: 'quietRewrite',
      operation: 'save',
      receiverKind: 'document',
      operators: null,
      fields: null,
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    'removed: the quiet rewrite commits at the maintenance writer site',
  ),
  siteWriter(
    'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage',
    false,
    'maintenance-rewrite lifecycle-owner exact $set, base-pinned to the maintenance base; stage-less under the arm off, staged and published under it',
    { ownerLeaf: PHASE3, reachability: 'maintenance' },
  ),

  // ---- phase 4: hierarchy, lifecycle, creation ----
  terminal({
    key: 'packages/api/src/models/page.ts#createPage:create',
    file: 'packages/api/src/models/page.ts',
    symbol: 'createPage',
    operation: 'create',
    receiverKind: 'model',
    operators: null,
    fields: null,
    writesPinnedFields: true,
    reachability: 'user',
    ownerLeaf: PHASE4,
    closure:
      'under page-marker-producers the insert is the hierarchy creation: internal path, creation marker and prepared receipt, published by the exact creation-publication CAS of the publication site writer; redirect stubs keep the marker-null seed, and the stub a joint path move leaves goes through the typed redirect-stub adapter (fixed id, pointer and authorization path initialized in the same insert)',
    landed: true,
    interlocked: true,
  }),
  terminal({
    key: 'packages/api/src/models/page.ts#purgeCollabLineage:updateOne',
    file: 'packages/api/src/models/page.ts',
    symbol: 'purgeCollabLineage',
    operation: 'updateOne',
    receiverKind: 'model',
    operators: ['$set'],
    fields: ['yjsState', 'yjsCheckpointAt', 'collabLifecycleVersion'],
    writesPinnedFields: false,
    reachability: 'user',
    ownerLeaf: PHASE4,
    closure:
      'lifecycle-owner profile owned by trash / restore: under a joint path move the Y.Doc reset and the epoch base + 1 in one CAS pinned to the owned marker and the sealed revision / currentRevision / epoch; only the captured epoch rows are purged',
    landed: true,
    interlocked: true,
  }),
  terminal({
    key: 'packages/api/src/models/page.ts#updatePageProperty:updateOne',
    file: 'packages/api/src/models/page.ts',
    symbol: 'updatePageProperty',
    operation: 'updateOne',
    receiverKind: 'model',
    operators: null,
    fields: null,
    passthrough: true,
    writesPinnedFields: true,
    reachability: 'user',
    ownerLeaf: PHASE4,
    closure:
      'rename is live, delete / revert are dead profiles of this one site; the epoch is the base it read + 1 as a literal $set pinned to that base; redirectTo null and both transition fields null in the interlock (a joint path move writes through its own exact-marker variants instead)',
    landed: true,
    interlocked: true,
  }),
  tombstone(
    terminal({
      key: 'packages/api/src/models/page.ts#pushToGrantedUsers:save',
      file: 'packages/api/src/models/page.ts',
      symbol: 'pushToGrantedUsers',
      operation: 'save',
      receiverKind: 'document',
      operators: null,
      fields: null,
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    'removed: the dead static is deleted; grantedUsers changes go through the claim and visibility commands',
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/models/page.ts#updateExtended:save',
      file: 'packages/api/src/models/page.ts',
      symbol: 'updateExtended',
      operation: 'save',
      receiverKind: 'document',
      operators: null,
      fields: null,
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    'removed: the dead method and its updateSlackChannel delegate are deleted',
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/models/page.ts#updateRevision:updateOne',
      file: 'packages/api/src/models/page.ts',
      symbol: 'updateRevision',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['revision'],
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    'removed: the dead static is deleted; the content pointer moves only through the content commands',
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/service/page-history/deletion.ts#deletePageWithMode:deleteOne',
      file: 'packages/api/src/service/page-history/deletion.ts',
      symbol: 'deletePageWithMode',
      operation: 'deleteOne',
      receiverKind: 'model',
      operators: null,
      fields: null,
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE4,
      closure: '',
    }),
    "removed: the hard delete issues its deleteOne through the deletion site's writer",
  ),
  siteWriter(
    'service/page-history/deletion.ts#deletePageWithMode',
    true,
    'exact-identity deleteOne: one ObjectId _id and historyTransition null, with accessPolicyTransition null (arm off) or the owned marker id / fence / kind and generation (a joint path delete, also pinned to the sealed path, redirect target, pointer and content base); every collection cleaned after the delete was adopted',
    { ownerLeaf: PHASE6, interlocked: true },
  ),
  terminal({
    key: 'packages/api/src/models/page.ts#prepareImportedPageCreation:create',
    file: 'packages/api/src/models/page.ts',
    symbol: 'prepareImportedPageCreation',
    operation: 'create',
    receiverKind: 'model',
    operators: null,
    fields: null,
    writesPinnedFields: true,
    reachability: 'maintenance',
    ownerLeaf: IMPORT_PUBLICATION,
    closure: "a data import's insert at its internal path under its own creation marker with the plan's ids, published by the creation-publication site writer",
    landed: true,
    interlocked: true,
  }),
  siteWriter(
    'service/page-access/hierarchy-operations.ts#markRedirectStub',
    true,
    'D-4: a hard delete marks every redirect stub it removes before it removes any (marker and generation N + 1, pinned to the sealed path, redirectTo, generation and both transitions null), and gives the marker back on a stub it never removed',
    { ownerLeaf: PHASE4, interlocked: true },
  ),

  siteWriter(
    'service/page-access/user-home-rollout.ts#repointUserHomeStubs',
    true,
    "a user page's redirect stub from the root pointer to the page's own policy, pinned to the stub, the root pointer and both transitions null",
    { ownerLeaf: PHASE4, interlocked: true },
  ),
  siteWriter(
    'service/page-access/hierarchy-creation.ts#fenceProvisionalCreation',
    true,
    'C-3 fence: generation + 1 and the fencing operation, pinned to the prepared receipt, its creation marker, the captured generation and no content pointer',
    { ownerLeaf: PHASE4, interlocked: true },
  ),
  siteWriter(
    'service/page-access/hierarchy-creation.ts#publishHierarchyCreation',
    true,
    'C-2(e) publication: the exact PAGE_CREATION_PUBLICATION_PROFILE $set (path, pointer, seed, initial visibility, generation + 1, cleared creation marker, published receipt) pinned to the prepared receipt, its own creation marker, the captured generation and no content pointer; outbox gate before, content sequence after',
    { ownerLeaf: PHASE6, interlocked: true },
  ),
  siteWriter(
    'service/page-access/hierarchy-creation.ts#cancelHierarchyCreation',
    true,
    'C-4 cancel: cancelled receipt and generation + 1, pinned to the prepared receipt, its creation marker, the captured generation and no content pointer; the marker stays',
    { ownerLeaf: PHASE4, interlocked: true },
  ),

  // ---- page-history repair ----
  tombstone(
    terminal({
      key: 'packages/api/src/service/page-history/repair.ts#claimAndAssignSequence:updateOne',
      file: 'packages/api/src/service/page-history/repair.ts',
      symbol: 'claimAndAssignSequence',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['historySequence', 'pendingHistoryEntry'],
      writesPinnedFields: false,
      reachability: 'maintenance',
      ownerLeaf: PHASE3,
      closure: '',
    }),
    'removed: the claim commits at the repair writer site',
  ),
  siteWriter(
    'service/page-history/repair.ts#commitRepairSequenceClaim',
    false,
    'allocator CAS pinned to the fresh Page pointers and both transitions null, for a reachable candidate only',
    { ownerLeaf: PHASE3, reachability: 'maintenance' },
  ),
  siteWriter(
    'service/page-history/repair.ts#restoreDemotedPage',
    false,
    'tracking-state CAS pinned to the observed counter, an untracked state, an empty outbox and both transitions null',
    { ownerLeaf: PHASE3, reachability: 'maintenance' },
  ),

  // ---- phase 5: realtime collaboration ----
  tombstone(
    terminal({
      key: 'packages/collab/src/persist-yjs-state.ts#persistYjsState:updateOne',
      file: 'packages/collab/src/persist-yjs-state.ts',
      symbol: 'persistYjsState',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['yjsState', 'yjsCheckpointAt'],
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE5,
      closure: '',
    }),
    'removed: the checkpoint commits at the collab persistence checkpoint site',
  ),
  tombstone(
    terminal({
      key: 'packages/collab/src/save-flow.ts#createSaveFlow.executeSave:updateOne-set-revision-currentRevision-contentType-lastUpdateUser-updatedAt',
      file: 'packages/collab/src/save-flow.ts',
      symbol: 'createSaveFlow.executeSave',
      operation: 'updateOne-set-revision-currentRevision-contentType-lastUpdateUser-updatedAt',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['revision', 'currentRevision', 'contentType', 'lastUpdateUser', 'updatedAt'],
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE5,
      closure: '',
    }),
    'removed: the pointer commits at the collab persistence pointer site',
  ),
  tombstone(
    terminal({
      key: 'packages/collab/src/save-flow.ts#createSaveFlow.executeSave:updateOne-set-status',
      file: 'packages/collab/src/save-flow.ts',
      symbol: 'createSaveFlow.executeSave',
      operation: 'updateOne-set-status',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['status'],
      writesPinnedFields: true,
      reachability: 'user',
      ownerLeaf: PHASE5,
      closure: '',
    }),
    'removed: the draft publisher is a required dependency; no inline status write remains',
  ),
  {
    key: 'packages/api/src/collab/attach.ts#attachCollabServer.models.Page',
    kind: 'model-handout',
    file: 'packages/api/src/collab/attach.ts',
    symbol: 'attachCollabServer.models.Page',
    receiverKind: 'model',
    operation: 'handout',
    operators: null,
    fields: null,
    writesPinnedFields: false,
    reachability: 'user',
    ownerLeaf: PHASE5,
    closure: 'removed: collab receives the typed persistence port, never a Page model',
    landed: true,
    expected: 'expected-absent',
  },
  siteWriter(
    'collab/persistence.ts#commitCollabCheckpoint',
    false,
    'maintenance checkpoint: exact $set { yjsState, yjsCheckpointAt } pinned to the maintenance base (path, both pointers, epoch, Page-local authorization fields, both transitions and redirect null, not deleted, not an artifact) and to the exact stored checkpoint bytes and time',
    { ownerLeaf: PHASE5, reachability: 'maintenance', interlocked: true },
  ),
  siteWriter(
    'collab/persistence.ts#commitCollabPointer',
    false,
    'collab save pointer: exact $set { revision, currentRevision, contentType, lastUpdateUser, updatedAt } under the base-pinned protected predicate and not an artifact, after the save-linked checkpoint was accepted; staging, publish and reader reachability under the revision-staging arm',
    { ownerLeaf: PHASE5, interlocked: true },
  ),

  // ---- phase 5: recovery repair (maintenance only) ----
  siteWriter(
    'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition',
    true,
    "D-5: literal $set of the pointer / authorization path / path / status of a diverged Page to its operation's fixed final, pinned to the marker id, fence, kind, N+1, redirectTo null, the observed raw presence and value of every overwritten field and the sealed source of every preserved one",
    { ownerLeaf: PHASE5_REPAIR, reachability: 'maintenance', interlocked: true },
  ),
  siteWriter(
    'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker',
    true,
    "D-8: one CAS replacing an orphan / unknown / terminal-diverged marker with the repair's own pointer marker and generation G+1, pinned to the old opaque operation id and the observed generation G",
    { ownerLeaf: PHASE5_REPAIR, reachability: 'maintenance', interlocked: true },
  ),

  // ---- phase 6: boot migrations, raw migrations, dedup, plugin boundary ----
  tombstone(
    terminal({
      key: 'packages/api/src/migration/migrations/page-status-default.ts#fn:updateMany',
      file: 'packages/api/src/migration/migrations/page-status-default.ts',
      symbol: 'fn',
      operation: 'updateMany',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['status'],
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row status write at the status boot migration's site",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/migration/migrations/collab-lifecycle-version.ts#fn:updateMany',
      file: 'packages/api/src/migration/migrations/collab-lifecycle-version.ts',
      symbol: 'fn',
      operation: 'updateMany',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['collabLifecycleVersion'],
      writesPinnedFields: false,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row missing-only epoch write at the epoch boot migration's site",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/migration/migrations/relocate-reserved-api-paths.ts#fn:updateOne',
      file: 'packages/api/src/migration/migrations/relocate-reserved-api-paths.ts',
      symbol: 'fn',
      operation: 'updateOne',
      receiverKind: 'model',
      operators: ['$set'],
      fields: ['path'],
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row path write at the relocation's site, legacy and compare only",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/migration/migrations/page-liker-seenusers-to-relations.ts#fn:updateMany-unset-liker-seenUsers',
      file: 'packages/api/src/migration/migrations/page-liker-seenusers-to-relations.ts',
      symbol: 'fn',
      operation: 'updateMany-unset-liker-seenUsers',
      receiverKind: 'native-collection',
      operators: ['$unset'],
      fields: ['liker', 'seenUsers'],
      writesPinnedFields: false,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row unset at the relation migration's site, pinned to the copied arrays",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-set-creator-lastUpdateUser',
      file: 'packages/api/src/util/dedup-users.ts',
      symbol: 'reassignUserReferences',
      operation: 'updateMany-set-creator-lastUpdateUser',
      receiverKind: 'native-collection',
      operators: ['$set'],
      fields: ['creator', 'lastUpdateUser'],
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row Page reference write at the dedup's site",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-addToSet-grantedUsers-liker-seenUsers',
      file: 'packages/api/src/util/dedup-users.ts',
      symbol: 'reassignUserReferences',
      operation: 'updateMany-addToSet-grantedUsers-liker-seenUsers',
      receiverKind: 'native-collection',
      operators: ['$addToSet'],
      fields: ['grantedUsers', 'liker', 'seenUsers'],
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row Page reference write at the dedup's site",
  ),
  tombstone(
    terminal({
      key: 'packages/api/src/util/dedup-users.ts#reassignUserReferences:updateMany-pull-grantedUsers-liker-seenUsers',
      file: 'packages/api/src/util/dedup-users.ts',
      symbol: 'reassignUserReferences',
      operation: 'updateMany-pull-grantedUsers-liker-seenUsers',
      receiverKind: 'native-collection',
      operators: ['$pull'],
      fields: ['grantedUsers', 'liker', 'seenUsers'],
      writesPinnedFields: true,
      reachability: 'maintenance',
      ownerLeaf: PHASE6,
      closure: '',
    }),
    "removed: the per-row Page reference write at the dedup's site",
  ),
  siteWriter(
    'migration/migrations/page-status-default.ts#pageStatusDefault',
    true,
    'maintenance-page-status: per-row $set { status: published } pinned to the unset status as stored, both transitions null and a published or absent receipt; prepared and cancelled creations are never published',
    { ownerLeaf: PHASE6, reachability: 'maintenance', interlocked: true },
  ),
  siteWriter(
    'migration/migrations/collab-lifecycle-version.ts#collabLifecycleVersion',
    false,
    'maintenance-collab-version: per-row $set { collabLifecycleVersion: 0 } on a row without the field only',
    { ownerLeaf: PHASE6, reachability: 'maintenance' },
  ),
  siteWriter(
    'migration/migrations/relocate-reserved-api-paths.ts#relocateReservedApiPaths',
    true,
    'maintenance-relocate-path: per-row $set { path } pinned to the path it was read at and both transitions null; legacy and compare only, refused under frozen and model before any write',
    { ownerLeaf: PHASE6, reachability: 'maintenance', interlocked: true },
  ),
  siteWriter(
    'migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations',
    false,
    'maintenance-unset-page-relations: per-row $unset { liker, seenUsers } pinned to the arrays the copy captured, after the relation check',
    { ownerLeaf: PHASE6, reachability: 'maintenance' },
  ),
  siteWriter(
    'util/dedup-users.ts#reassignPageUserReferences',
    true,
    'maintenance-dedup-user: per-row $set of the changed user fields from the finite table, pinned to their captured values and both transitions null; legacy and compare only',
    { ownerLeaf: PHASE6, reachability: 'maintenance', interlocked: true },
  ),
  siteWriter(
    'service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess',
    true,
    'migration-page-access: per-row $set { effectiveAccessPolicyId, authorizationPath, accessGeneration } pinned to the captured raw ACL, pointer, generation, both transitions null and the receipt; only before the model-authority arm',
    { ownerLeaf: PHASE6, reachability: 'maintenance', interlocked: true },
  ),
  // ---- a data import's later versions ----
  siteWriter(
    'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer',
    false,
    'the exact $set of one planned version, pinned to the previous pointer, the receipt, the history counter, an empty outbox and both transitions null',
    { ownerLeaf: IMPORT_HISTORY, reachability: 'maintenance', interlocked: true },
  ),
  {
    key: "packages/api/src/plugin/plugin-context.ts#PluginContext.model('Page')",
    kind: 'access-path',
    file: 'packages/api/src/plugin/plugin-context.ts',
    symbol: "PluginContext.model('Page')",
    receiverKind: 'model',
    operation: 'model-access',
    operators: null,
    fields: null,
    writesPinnedFields: false,
    reachability: 'user',
    ownerLeaf: PHASE6,
    closure: "crowi.model('Page') resolves to the stable boundary view at its resolution point, so the plugin receives the same view and never the raw Model",
    landed: true,
    expected: 'expected-present',
  },
  ...(
    [
      ['packages/plugin-search-elasticsearch/src/index.ts', "buildDriver.model('Page')"],
      ['packages/plugin-search-mongo/src/driver.ts', "createMongoSearchDriver.model('Page')"],
      ['packages/plugin-search-opensearch/src/index.ts', "buildDriver.model('Page')"],
      ['packages/plugin-slack/src/events.ts', "resolvePage.model('Page')"],
      ['packages/plugin-slack/src/events.ts', "resolveFolderCount.model('Page')"],
    ] as const
  ).map(
    ([file, symbol]): PageWriteSite => ({
      key: `${file}#${symbol}`,
      kind: 'access-path',
      file,
      symbol,
      receiverKind: 'model',
      operation: 'model-access',
      operators: null,
      fields: null,
      writesPinnedFields: false,
      reachability: 'user',
      ownerLeaf: PHASE6,
      closure: 'read-only first-party plugin access; covered by PLUGIN_MODEL_ACCESS_ALLOWLIST and the boundary view',
      landed: true,
      expected: 'expected-present',
    }),
  ),
];

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export type PageContentCommandId = 'push-revision' | 'update-page' | 'maintenance-rewrite' | 'import-revision-append';

/**
 * The exact `$set` keys each content command may write: `always` on every write, `timestamped`
 * only when the caller does not ask to preserve `lastUpdateUser` / `updatedAt`. A maintenance rewrite
 * never moves the timestamps.
 */
export const PAGE_CONTENT_COMMAND_PROFILES = {
  'push-revision': { always: ['revision', 'contentType'], timestamped: ['lastUpdateUser', 'updatedAt'] },
  'update-page': {
    always: ['revision', 'currentRevision', 'contentType', 'yjsState', 'yjsCheckpointAt', 'collabLifecycleVersion'],
    timestamped: ['lastUpdateUser', 'updatedAt'],
  },
  'maintenance-rewrite': {
    always: ['revision', 'currentRevision', 'contentType', 'yjsState', 'yjsCheckpointAt', 'collabLifecycleVersion'],
    timestamped: [],
  },
  // An imported version keeps its own author and date, so they are always written.
  'import-revision-append': { always: ['revision', 'contentType', 'lastUpdateUser', 'updatedAt'], timestamped: [] },
} as const satisfies Record<PageContentCommandId, { readonly always: readonly string[]; readonly timestamped: readonly string[] }>;

/**
 * The exact `$set` keys of the seed write that gives a just-inserted Page its first content pointer. It is the
 * only content profile that names `grant` / `grantedUsers`, and only to write the initial visibility the insert
 * already fixed; no existing-Page content command may carry them.
 */
export const PAGE_CREATION_SEED_PROFILE = ['revision', 'contentType', 'grant', 'grantedUsers', 'lastUpdateUser', 'updatedAt'] as const;

/**
 * The exact `$set` keys of a creation's publication: the one write that moves a Page from its internal path to the
 * requested one with its seed, its first pointer, its initial visibility, the next generation and the cleared
 * creation marker. Declared apart from the seed profile, which keeps refusing any row that carries a marker.
 */
export const PAGE_CREATION_PUBLICATION_PROFILE = PAGE_WRITE_SITE_PROFILES['service/page-access/hierarchy-creation.ts#publishHierarchyCreation'].$set;

/** Everything a command does besides writing the Page row. All of it is bound to the same normalized page id. */
export type PageWriteEffect =
  | 'page-update-event'
  | 'live-doc-invalidation'
  | 'sequence-allocation'
  | 'page-yjs-update-purge-by-page'
  | 'page-yjs-update-lineage-cleanup'
  | 'bookmark-count-read'
  | 'conditional-update-grant'
  | 'page-event-outbox'
  | 'history-event-upsert'
  | 'revision-history-sequence'
  | 'renderer-cache-eviction'
  | 'share-cleanup'
  | 'multi-collection-cleanup';

export type PageWriteLiveness = 'live' | 'dead';

export interface PageWriteCommand {
  readonly id: string;
  /** Terminal site keys this command may reach (a command may share a site with others under a different profile). */
  readonly sites: readonly string[];
  /** The `Page` static that exposes the command, or null when no public static carries it. Only `live` commands with a static are forwarded by the closed boundary view. */
  readonly staticName: string | null;
  readonly ownerLeaf: PageWriteOwnerLeaf;
  readonly landed: boolean;
  readonly liveness: PageWriteLiveness;
  readonly effects: readonly PageWriteEffect[];
  /** The exact `$set` / `$inc` shape the command's typed builder produces, where it is closed; otherwise the closure text says how it is bound. */
  readonly shape: string;
}

/**
 * The complete effect set of `Page.updatePage`, all run only after the write was accepted: the event, the live
 * document invalidation, the sequence, the cleanup of the superseded lineage's queued Yjs rows (bounded to that
 * epoch) and the bookmark count. Visibility never changes here.
 */
export const UPDATE_PAGE_EFFECTS = [
  'page-update-event',
  'live-doc-invalidation',
  'sequence-allocation',
  'page-yjs-update-lineage-cleanup',
  'bookmark-count-read',
] as const satisfies readonly PageWriteEffect[];

const PT = 'service/page-access/page-transition.ts';
const PH = 'service/page-history';

export const PAGE_WRITE_COMMANDS: readonly PageWriteCommand[] = [
  {
    id: 'push-revision',
    sites: ['packages/api/src/models/page.ts#pushRevision:updateOne'],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: ['sequence-allocation'],
    shape: '$set { revision, contentType } + { lastUpdateUser, updatedAt } unless preserveTimestamps',
  },
  {
    id: 'update-page',
    sites: ['packages/api/src/models/page.ts#pushRevision:updateOne'],
    staticName: 'updatePage',
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: UPDATE_PAGE_EFFECTS,
    shape:
      '$set { revision, currentRevision, contentType, yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion } + { lastUpdateUser, updatedAt } unless preserveTimestamps',
  },
  {
    id: 'set-page-access-transition',
    sites: [`${PT}#setPageAccessTransition`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { accessPolicyTransition, accessGeneration: N + 1 }',
  },
  {
    id: 'write-page-under-access-transition',
    sites: [`${PT}#writePageUnderAccessTransition`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set of the kind-owned fields only (pointer, authorizationPath, status, path)',
  },
  {
    id: 'clear-page-access-transition',
    sites: [`${PT}#clearPageAccessTransition`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { accessPolicyTransition: null, accessGeneration: N + 2 }',
  },
  {
    id: 'repair-terminal-page-transition',
    sites: [`${PT}#clearPageAccessTransition`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { accessPolicyTransition: null, accessGeneration: N + 2 } from the marker-held source or the resolved final',
  },
  {
    id: 'page-event',
    sites: [`${PH}/page-event-command.ts#runPageEventCommand:event`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: ['page-event-outbox', 'history-event-upsert'],
    shape: '$set of the plan fields + historySequence + pendingHistoryEntry',
  },
  {
    id: 'page-event-no-event',
    sites: [`${PH}/page-event-command.ts#runPageEventCommand:noEvent`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set of the plan fields only',
  },
  {
    id: 'drain-pending-history-entry',
    sites: [`${PH}/materialize.ts#drainPendingHistoryEntry`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: ['history-event-upsert', 'revision-history-sequence'],
    shape: '$unset { pendingHistoryEntry }',
  },
  {
    id: 'enter-history-transition',
    sites: [`${PH}/transition.ts#enterTransition`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: [],
    shape:
      '$set { path, status: renaming, historyTransition } (+ { yjsState: null, yjsCheckpointAt: null } for a trash or restore) + $inc { collabLifecycleVersion: 1 }',
  },
  {
    id: 'allocate-content-sequence',
    sites: [`${PH}/content-sequence.ts#allocateContentSequence`],
    staticName: null,
    ownerLeaf: PHASE1_OPS,
    landed: true,
    liveness: 'live',
    effects: ['revision-history-sequence'],
    shape: '$set { historySequence, historyTracking, pendingHistoryEntry }',
  },
  {
    id: 'create-page',
    // The insert is the hierarchy leaf's; the arm-off seed rides the creation profile of the pushRevision site, the
    // publication under page-marker-producers its own site writer.
    sites: [
      'packages/api/src/models/page.ts#createPage:create',
      'packages/api/src/models/page.ts#pushRevision:updateOne',
      'service/page-access/hierarchy-creation.ts#publishHierarchyCreation',
    ],
    staticName: 'createPage',
    ownerLeaf: PHASE4,
    landed: true,
    liveness: 'live',
    effects: ['page-update-event', 'sequence-allocation'],
    shape:
      'arm off / redirect stub: insert with redirectTo and the marker-null seed; page-marker-producers: internal-path insert under the creation marker, then the creation-publication $set (PAGE_CREATION_PUBLICATION_PROFILE)',
  },
  {
    id: 'import-page-create',
    sites: ['packages/api/src/models/page.ts#prepareImportedPageCreation:create', 'service/page-access/hierarchy-creation.ts#publishHierarchyCreation'],
    staticName: null,
    ownerLeaf: IMPORT_PUBLICATION,
    landed: true,
    liveness: 'live',
    effects: ['sequence-allocation'],
    shape:
      'internal-path insert under the creation marker, then the creation-publication $set (PAGE_CREATION_PUBLICATION_PROFILE); the publication takes no content sequence, which the import numbers itself',
  },
  {
    id: 'import-revision-append',
    sites: ['repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer'],
    staticName: null,
    ownerLeaf: IMPORT_HISTORY,
    landed: true,
    liveness: 'live',
    effects: ['sequence-allocation'],
    shape: '$set { revision, contentType, lastUpdateUser, updatedAt } from the planned version; the number is allocated afterwards',
  },
  {
    id: 'create-draft',
    sites: [
      'packages/api/src/models/page.ts#createDraftPage:create',
      'packages/api/src/models/page.ts#pushRevision:updateOne',
      'service/page-access/hierarchy-creation.ts#publishHierarchyCreation',
    ],
    staticName: 'createDraftPage',
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: ['sequence-allocation'],
    shape: 'insert with redirectTo: null and the initial visibility fixed; the seed is the creation profile (PAGE_CREATION_SEED_PROFILE)',
  },
  {
    id: 'claim-change',
    sites: ['service/page-access/mutation-operations.ts#commitLinkClaimPage'],
    staticName: 'findPageByIdForSharedLinkAccess',
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: 'explicit $set of the whole canonical grantedUsers array under a base predicate; no marker and no array atomics',
  },
  {
    id: 'comment-count',
    sites: ['packages/api/src/models/page.ts#updateCommentCount:updateOne'],
    staticName: 'updateCommentCount',
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { commentCount }',
  },
  {
    id: 'plugin-metadata-set',
    sites: ['service/page-access/plugin-page-metadata.ts#pluginPageMetadata'],
    staticName: null,
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set of the encoded plugin namespace field',
  },
  {
    id: 'plugin-metadata-remove',
    sites: ['service/page-access/plugin-page-metadata.ts#pluginPageMetadata'],
    staticName: null,
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$unset of the encoded plugin namespace field',
  },
  {
    id: 'maintenance-rewrite',
    sites: ['packages/api/src/models/page.ts#pushRevision:updateOne', 'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage'],
    staticName: null,
    ownerLeaf: PHASE3,
    landed: true,
    liveness: 'live',
    effects: ['sequence-allocation', 'live-doc-invalidation', 'renderer-cache-eviction'],
    shape: 'event-emitting: the update-page profile pinned to sourceRevisionId; quiet: the maintenance-rewrite lifecycle-owner $set at its own site',
  },
  {
    id: 'rename',
    sites: ['packages/api/src/models/page.ts#updatePageProperty:updateOne'],
    staticName: 'rename',
    ownerLeaf: PHASE4,
    landed: true,
    liveness: 'live',
    effects: ['live-doc-invalidation', 'page-update-event'],
    shape: '$set { path, ... } + $inc { collabLifecycleVersion: 1 } (becomes a base + 1 $set)',
  },
  {
    id: 'purge-collab-lineage',
    sites: ['packages/api/src/models/page.ts#purgeCollabLineage:updateOne'],
    staticName: 'purgeCollabLineage',
    ownerLeaf: PHASE4,
    landed: true,
    liveness: 'live',
    effects: ['page-yjs-update-lineage-cleanup'],
    shape:
      'owner (joint trash / restore): $set { yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: base + 1 } pinned to the owned marker; journal-only ({ previousEpoch }): no Page write, removes only the rows of that epoch and older',
  },
  {
    id: 'maintenance-page-status',
    sites: ['migration/migrations/page-status-default.ts#pageStatusDefault'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { status: published } per row, pinned to the unset status, both transitions null and a published or absent receipt',
  },
  {
    id: 'maintenance-collab-version',
    sites: ['migration/migrations/collab-lifecycle-version.ts#collabLifecycleVersion'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { collabLifecycleVersion: 0 } per row without the field',
  },
  {
    id: 'maintenance-relocate-path',
    sites: ['migration/migrations/relocate-reserved-api-paths.ts#relocateReservedApiPaths'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$set { path } per row pinned to the captured path and both transitions null; legacy and compare only',
  },
  {
    id: 'maintenance-unset-page-relations',
    sites: ['migration/migrations/page-liker-seenusers-to-relations.ts#pageLikerSeenUsersToRelations'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape: '$unset { liker, seenUsers } per row pinned to the captured arrays',
  },
  {
    id: 'maintenance-dedup-user',
    sites: ['util/dedup-users.ts#reassignPageUserReferences'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape:
      '$set of the changed fields among creator, lastUpdateUser, grantedUsers, liker, seenUsers per row, pinned to their captured values; legacy and compare only',
  },
  {
    id: 'migration-page-access',
    sites: ['service/page-access/legacy-access-backfill.ts#writeMigratedPageAccess'],
    staticName: null,
    ownerLeaf: PHASE6,
    landed: true,
    liveness: 'live',
    effects: [],
    shape:
      '$set { effectiveAccessPolicyId, authorizationPath, accessGeneration } per row under the exact backfill CAS; only while the model-authority arm is off',
  },
  {
    id: 'hard-delete',
    sites: ['service/page-history/deletion.ts#deletePageWithMode'],
    staticName: 'completelyDeletePage',
    ownerLeaf: PHASE4,
    landed: true,
    liveness: 'live',
    effects: ['multi-collection-cleanup', 'share-cleanup'],
    shape: 'deleteOne by id with the cleanup of eight collections',
  },
];

/** The three parts one content-pointer writer's arm needs, switched on together or not at all. */
export interface ProtectedContentWriterClosure {
  readonly basePinnedCas: boolean;
  readonly revisionStaging: boolean;
  readonly readerReachability: boolean;
  readonly ownerLeaf: PageWriteOwnerLeaf;
}

export type ProtectedContentWriterId = 'pushRevision' | 'createPage' | 'createDraft' | 'maintenance-event' | 'maintenance-quiet' | 'collab-pointer';

/**
 * Every writer of a Page content pointer and whether its arm is wired: the base-pinned compare-and-set, Revision
 * staging with publish-before-supersede, and reader reachability. A declaration of this build, backed by the
 * source gate and the writers' own on/off and fault-injection tests — never an inference about a running fleet.
 */
export const PROTECTED_CONTENT_WRITER_CLOSURES: Readonly<Record<ProtectedContentWriterId, ProtectedContentWriterClosure>> = {
  pushRevision: { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE3 },
  createPage: { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE3 },
  createDraft: { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE3 },
  'maintenance-event': { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE3 },
  'maintenance-quiet': { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE3 },
  'collab-pointer': { basePinnedCas: true, revisionStaging: true, readerReachability: true, ownerLeaf: PHASE5 },
};

/**
 * Symbols that only forward to a command (never a terminal write themselves), and whether anything still
 * calls them. `exitTransition` is live: it hands its write to the page-event command, so it owns no site.
 */
export interface PageWriteDelegate {
  readonly symbol: string;
  readonly file: string;
  readonly delegatesTo: string;
  readonly liveness: PageWriteLiveness;
}

export const PAGE_WRITE_DELEGATES: readonly PageWriteDelegate[] = [
  { symbol: 'exitTransition', file: 'packages/api/src/service/page-history/transition.ts', delegatesTo: 'page-event', liveness: 'live' },
  { symbol: 'updatePage', file: 'packages/api/src/models/page.ts', delegatesTo: 'update-page', liveness: 'live' },
  { symbol: 'findPageByIdForSharedLinkAccess', file: 'packages/api/src/models/page.ts', delegatesTo: 'claim-change', liveness: 'live' },
];

/**
 * The sites that must be landed and interlocked before the marker-producing commands may run: every
 * user-reachable writer of a pinned field. Maintenance-only writers run under a drain or an explicit
 * administrator action and are a documented residual window, so they are not part of this set.
 */
export function markerProducerInterlockSites(sites: readonly PageWriteSite[] = PAGE_WRITE_SITES): readonly PageWriteSite[] {
  return sites.filter(
    (site) =>
      site.expected === 'expected-present' &&
      site.writesPinnedFields &&
      site.reachability === 'user' &&
      site.kind !== 'access-path' &&
      site.kind !== 'model-handout',
  );
}

/**
 * The `Page` static names the closed boundary view forwards besides reads: exactly the statics of the
 * live commands, fixed here from the registry rather than from any call shape.
 */
export function deriveLiveCommandStatics(commands: readonly PageWriteCommand[] = PAGE_WRITE_COMMANDS): readonly string[] {
  return [
    ...new Set(commands.filter((command) => command.liveness === 'live' && command.staticName !== null).map((command) => command.staticName as string)),
  ].sort();
}

// ---------------------------------------------------------------------------------------------
// Revision readers
// ---------------------------------------------------------------------------------------------

/** A: the caller names the revision. B: derived from the Page's canonical pointer. C: a page-wide scan. D: metadata only, no body or id leaves. */
export type RevisionReadClass = 'A' | 'B' | 'C' | 'D';
export type RevisionAccessKind = 'model-access' | 'terminal-read' | 'populate' | 'native-collection';

export interface RevisionReadSite {
  readonly key: string;
  readonly kind: RevisionAccessKind;
  readonly file: string;
  readonly symbol: string;
  readonly operation: string;
  readonly class: RevisionReadClass;
  /** The consumer this site belongs to (revision detail, artifact, attachment usage, ...). */
  readonly family: string;
  readonly ownerLeaf: PageWriteOwnerLeaf;
  readonly closure: string;
  readonly landed: boolean;
  readonly expected: PageWriteExpected;
  /** B sites that only run from a drain or an explicit administrator action. */
  readonly reachability: PageWriteReachability;
}

export const REVISION_READ_SITES: readonly RevisionReadSite[] = REVISION_READ_SITE_ENTRIES;

/** Evidence-free helpers phase 3 deletes: while any of them exists the revision arm is not ready. */
export interface RevisionHelperTombstone {
  readonly symbol: string;
  readonly file: string;
  readonly ownerLeaf: PageWriteOwnerLeaf;
  readonly reason: string;
}

export const REVISION_HELPER_TOMBSTONES: readonly RevisionHelperTombstone[] = [
  { symbol: 'findRevision', file: 'packages/api/src/models/revision.ts', ownerLeaf: PHASE3, reason: 'full-body lookup by caller id without Page evidence' },
  {
    symbol: 'findRevisions',
    file: 'packages/api/src/models/revision.ts',
    ownerLeaf: PHASE3,
    reason: 'full-body batch lookup by caller ids without Page evidence',
  },
];

// ---------------------------------------------------------------------------------------------
// First-party plugins allowed to hold Page / Revision model access
// ---------------------------------------------------------------------------------------------

/** The first-party plugin packages whose Page / Revision access sites are in this registry. External plugins are outside the static gate. */
export const PLUGIN_MODEL_ACCESS_ALLOWLIST: readonly string[] = [
  '@crowi/plugin-search-elasticsearch',
  '@crowi/plugin-search-mongo',
  '@crowi/plugin-search-opensearch',
  '@crowi/plugin-slack',
];

export interface LoadedPluginCapabilityInput {
  readonly packageName: string;
  readonly modelAccess: readonly string[];
}

export type PluginModelAccessReadiness =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'plugin-model-access-not-allowlisted'; readonly message: string };

/**
 * Whether every loaded plugin that declares Page or Revision model access is a first-party package this
 * registry knows. Pure: the caller passes the inventory in. The message names plugin packages only (an
 * identifier), never configuration, model contents or credentials.
 */
export function assertPluginModelAccessReady(loadedPlugins: readonly LoadedPluginCapabilityInput[]): PluginModelAccessReadiness {
  const unknown = loadedPlugins
    .filter((plugin) => plugin.modelAccess.some((name) => name === 'Page' || name === 'Revision'))
    .filter((plugin) => !PLUGIN_MODEL_ACCESS_ALLOWLIST.includes(plugin.packageName))
    .map((plugin) => plugin.packageName)
    .sort();
  if (unknown.length === 0) return { ok: true };
  return {
    ok: false,
    reason: 'plugin-model-access-not-allowlisted',
    message: `plugin(s) declare Page or Revision model access without being allowlisted: ${unknown.join(', ')}`,
  };
}

/**
 * A like, an unlike, a watch change, a recorded view, a comment post or a comment removal is a relation write, not a Page write: it never touches the Page collection, so it
 * is not in `PAGE_WRITE_SITES` or `PAGE_WRITE_COMMANDS`. Its HTTP boundary is listed here instead: each route reaches the
 * relation only through its pure handler and the injected service.
 */
export interface PageRelationWriteRouteSite {
  readonly route: string;
  readonly handler: string;
  readonly service: string;
  /** True when the route's callback does anything beyond handing the request to its pure handler (only a comment post or removal is inspected for this). */
  readonly hasDirectWrite: boolean;
}

export const PAGE_RELATION_WRITE_ROUTES: readonly PageRelationWriteRouteSite[] = [
  { route: 'likePageRoute', handler: 'handlePageLike', service: 'setPageLike', hasDirectWrite: false },
  { route: 'unlikePageRoute', handler: 'handlePageLike', service: 'setPageLike', hasDirectWrite: false },
  { route: 'setWatchStatusRoute', handler: 'handleWatchStatusWrite', service: 'setWatchStatus', hasDirectWrite: false },
  { route: 'seenPageRoute', handler: 'handlePageSeenWrite', service: 'markPageSeen', hasDirectWrite: false },
  { route: 'addCommentRoute', handler: 'handleAddPageComment', service: 'addPageComment', hasDirectWrite: false },
  { route: 'deleteCommentRoute', handler: 'handleDeletePageComment', service: 'deletePageComment', hasDirectWrite: false },
];
