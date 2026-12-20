/**
 * RFC-0006 Phase 4 Batch 4 — `page` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/page.ts`. 14 endpoints —
 * the largest single resource in the API. Wire-format parity with the
 * ts-rest era is preserved byte-for-byte (response shapes, error
 * envelopes, status codes, idempotency / leak-guard semantics).
 *
 * **jwtAuth ownership** (important):
 *
 *   The `revision` handler already installs
 *     app.use('/pages/*', createJwtAuth(crowi));
 *     app.use('/pages',   createJwtAuth(crowi));
 *   on the shared chain (see
 *   `packages/api/src/hono/handlers/revision.ts`). Hono does NOT dedupe
 *   middleware by reference — re-installing the same factory output on
 *   the same prefix would run JWT verify + `User.findById` twice per
 *   request. The page handler relies on the revision handler having
 *   registered first in `buildHonoApp`, and does NOT install jwtAuth
 *   itself. Phase 6 will revisit this implicit ordering when the
 *   Express bridge is removed.
 */
import { createHash, randomUUID } from 'node:crypto';

import {
  type ArtifactWriteRejection,
  cancelPageCreationRoute,
  claimPageLinkAccessRoute,
  createPageRoute,
  deletePageRoute,
  getPageRoute,
  getSeenUsersRoute,
  getWatchStatusRoute,
  IDEMPOTENCY_KEY_PATTERN,
  LIST_PAGES_PREFIX_LIMIT,
  LIST_PAGES_PREFIX_OFFSET,
  likePageRoute,
  listPageChildrenRoute,
  listPagesRoute,
  movePagePreviewRoute,
  PAGE_OPERATION_REQUIREMENTS,
  type PageCallerAccess,
  type PageContentType,
  PageGrantEnum,
  type PageWithRevision,
  type PageWithRevisionAndCallerAccess,
  type Revision,
  renamePageRoute,
  renameSubtreeRoute,
  restorePagePreviewRoute,
  resumePageCreationRoute,
  revertDeletedPageRoute,
  revertToRevisionRoute,
  seenPageRoute,
  setPageGrantRoute,
  setWatchStatusRoute,
  trashPagePreviewRoute,
  type UserPublic,
  unlikePageRoute,
  updatePageRoute,
} from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { Types } from 'mongoose';

import {
  type ArtifactIngestOptions,
  type ArtifactIngestRejection,
  type ArtifactInputSource,
  ArtifactInternalError,
  type ArtifactWriteFailure,
  ingestHtmlArtifact,
  sanitizeArtifactTarget,
} from 'src/artifact/ingest';
import { type ArtifactPolicySnapshot, isArtifactWriteEnabled, resolveArtifactPolicySnapshot } from 'src/artifact/policy';
import { AI_D03_DELIVERY_NOT_CONFIGURED, artifactWriteRejectionBody } from 'src/artifact/write-rejection';
import type Crowi from 'src/crowi';
import { guarded } from 'src/models/authorization-model-support';
import { readAuthorizationOperationByIdentity } from 'src/models/authorization-operation';
import {
  type CreatePageOptions,
  creatorPageListMatch,
  isTransitionalPageStatus,
  PageContentTypeConflictError,
  type PageDocument,
  type PageModel,
  readStartWithPageListMatch,
  STATUS_DELETED,
  STATUS_PUBLISHED,
} from 'src/models/page';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';
import { DECISION_PAGE_FIELDS } from 'src/models/page-read-evidence';
import type { SeenDocument } from 'src/models/seen';
import type { UserDocument } from 'src/models/user';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { isAuthorizationFrozenError } from 'src/service/page-access/cutover-state';
import { CreationNotPublishedError, cancelHierarchyCreation, finishHierarchyCreation } from 'src/service/page-access/hierarchy-creation';
import {
  executeHierarchyCommand,
  HIERARCHY_OPERATION_COMMANDS,
  type HierarchyCommandName,
  type HierarchyCommandOutcome,
  type HierarchyCommandRequest,
  hierarchyRequestFingerprint,
} from 'src/service/page-access/hierarchy-operations';
import { listJointChildren } from 'src/service/page-access/joint-hierarchy';
import {
  buildMovePreview,
  buildRestorePreview,
  buildTrashPreview,
  isHierarchyBusy,
  landsNonPublicOnTopPage,
  type MoveExecuteConfirmation,
  type MovePlanResult,
  restoreDestinationOf,
  TOP_PAGE_GRANT_PUBLIC_ONLY_ERROR,
  toMovePreview,
} from 'src/service/page-access/move-preview';
import { runLegacyVisibilityOperation } from 'src/service/page-access/mutation-operations';
import {
  findReachableRevision,
  populateCanonicalRevisions,
  requireRevisionReaderSnapshot,
  revisionReachabilityClause,
} from 'src/service/page-access/revision-reachability';
import { type ModelAccessHandle, type PageVersionEvidence, readRequestAuthority } from 'src/service/page-authorization-evaluator';
import {
  authorizePageRead,
  createCallerAccessNullReporter,
  type PageViewer,
  projectViewerCallerAccess,
  readCallerAccessForPages,
  readViewer,
} from 'src/service/page-authorization-read';
import { authorizeCreateScope, authorizePageMutation, userPageCreation, withPageWriteAuthorization } from 'src/service/page-authorization-write';
import { type ArtifactPreWriteAccepted, validatedStoredContentType } from 'src/service/page-body-write';
import { renamePageCommand } from 'src/service/page-history/commands/rename';
import { removeRestoreOccupantStub, restorePageCommand } from 'src/service/page-history/commands/restore';
import { type SubtreeRenameInput, subtreeRenameCommand } from 'src/service/page-history/commands/subtree-rename';
import { trashPageCommand } from 'src/service/page-history/commands/trash';
import {
  completeOperation,
  createPageHistoryOperation,
  hasOperationCompletionEvidence,
  type OperationKey,
  resolvePageHistoryOperation,
} from 'src/service/page-history/operation';
import { toPageHistoryEventSource } from 'src/service/page-history/page-event-command';
import { PAGE_LIST_PAGE_SELECT, PAGE_LIST_REVISION_SELECT } from 'src/util/page-list-projection';
import {
  computeRevisionRenderArtifactsAsync,
  type EnrichedPage,
  hasProjectedRevision,
  isPopulatedRevision,
  pageToListRowResponse,
  pageToResponse,
  populatePageRelationData,
} from 'src/util/page-response';
import { indexPageInSearchById } from 'src/util/page-search-index';
import { createRateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import { escapeRegExp } from 'src/util/regex';
import { pickRenderedAstShape, varyOnAstVersion } from 'src/util/rendered-ast-negotiation';
import { actorFromUser, isValidObjectId, loadGrantedPage, toUserPublic } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { withRateLimit } from '../middleware/rate-limit';
import { applyScope } from '../middleware/require-scope';

import { callerCredentialOf } from './_helpers/caller-credential';
import { DIRECT_READ, INTERNAL_ERROR_BODY, INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY, PAGE_WRITE_NOT_GRANTED_BODY } from './_helpers/errors';
import { creationCancelledBody, creationConflictBody, creationPendingBody, creationReceiptBody } from './page-creation-responses';
import { answerOutcome, answerRefusal, hierarchyConflictBody, PAGE_NOT_GRANTED_BODY, sendHierarchyAnswer } from './page-hierarchy-responses';

const debug = Debug('crowi:hono:handlers:page');

const VALID_GRANTS: number[] = Object.values(PageGrantEnum);

const EMPTY_ACCESS: ReadonlyMap<string, PageCallerAccess | null> = new Map();

const PAGE_LINK_SHARE_UNAVAILABLE_BODY = {
  error: { code: 'PAGE_LINK_SHARE_UNAVAILABLE' as const, message: 'This shared link is no longer available' as const },
};

/** A legacy ACL change the authority cutover froze (the fixed contract body; clients branch on the code). */
const AUTHORIZATION_FROZEN_BODY = {
  error: { code: 'AUTHORIZATION_FROZEN' as const, message: 'Authorization changes are frozen' as const },
};

const INVALID_GRANT_BODY = {
  error: {
    code: 'INVALID_GRANT' as const,
    message: 'grant must be one of 1 (public), 2 (restricted), 3 (specified), 4 (owner)' as const,
  },
};

// Build a 400 PAGE_* envelope without losing the literal narrowing on
// the `code` field (the contract widens `code` to `z.string()` for this
// resource so the helper keeps it simple).
const pageBadRequestBody = (code: string, message: string) => ({
  error: { code, message },
});

const TOP_PAGE_GRANT_PUBLIC_ONLY_BODY = { error: { ...TOP_PAGE_GRANT_PUBLIC_ONLY_ERROR } };

/** The fixed message of a content write that lost to a concurrent change after it began: re-read and retry. */
const PAGE_WRITE_RETRY_MESSAGE = 'The page was changed while this request was being applied. Reload the page and try again.';

/** The fixed message of a visibility change that applied nothing and may be retried. */
const PAGE_GRANT_RETRY_MESSAGE = 'The page visibility could not be changed right now. Try again.';

const pageRevisionConflictBody = () => ({
  error: { code: 'PAGE_REVISION_ERROR' as const, message: 'Revision error.' },
});

const pageLiveEditConflictBody = () => ({
  error: {
    code: 'PAGE_LIVE_EDIT_CONFLICT' as const,
    message: 'The change overlaps edits that someone editing this page has not saved, so nothing was written. Read the page again and retry.',
  },
});

const pageLiveWriteNotSavedBody = () => ({
  error: {
    code: 'PAGE_LIVE_WRITE_NOT_SAVED' as const,
    message:
      'The change was applied to the document being edited, but no revision was saved. Send the same request again; if it answers 409, read the page first.',
  },
});

/** The base Revision's body and what its live write sent, under the base's reachability; null when it has none. */
async function loadLiveWriteBase(crowi: Crowi, evidence: Readonly<PageVersionEvidence>) {
  if (evidence.revision === null) return null;
  requireRevisionReaderSnapshot(crowi);
  const Revision = crowi.model('Revision');
  const row = (await guarded('revision', () =>
    Revision.collection.findOne(
      { $and: [{ _id: evidence.revision, page: evidence.pageId }, revisionReachabilityClause(evidence)] },
      { projection: { body: 1, liveWriteBase: 1, savedBy: 1, editVia: 1 }, readPreference: 'primary' },
    ),
  )) as { body?: unknown; liveWriteBase?: unknown; savedBy?: unknown; editVia?: unknown } | null;
  if (!row || typeof row.body !== 'string' || typeof row.liveWriteBase !== 'string') return null;
  return { body: row.body, liveWriteBase: row.liveWriteBase, savedBy: String(row.savedBy), editVia: row.editVia };
}

/**
 * The body an ordinary write stores over a Revision made by a live write (RFC-0003 Supplement G3). That Revision also
 * holds what others had typed, which its own writer may never have read: the writer's next body is merged against what
 * it sent then. `null` when the write would wipe that input out. Anyone else read the saved body, so theirs is stored
 * as sent. When the stored body differs from the one sent, what was sent comes back as `liveWriteBase`, so the write
 * after this one is protected the same way.
 */
async function mergeOverLiveWrite(
  crowi: Crowi,
  evidence: Readonly<PageVersionEvidence>,
  write: Readonly<{ body: string; userId: string; editVia: string }>,
): Promise<Readonly<{ body: string; liveWriteBase?: string }> | null> {
  const asSent = { body: write.body };
  if (write.body === '') return asSent;
  const saved = await loadLiveWriteBase(crowi, evidence);
  if (!saved || saved.savedBy !== write.userId || saved.editVia !== write.editVia) return asSent;
  // Loaded lazily: the package entry also loads the collab engine (see `collab/attach.ts`).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { dropsAbsorbedInput, mergeThreeWay, normalizeBodyNewlines } = require('@crowi/collab') as typeof import('@crowi/collab');
  const liveWriteBase = normalizeBodyNewlines(saved.liveWriteBase);
  const body = normalizeBodyNewlines(saved.body);
  const theirs = normalizeBodyNewlines(write.body);
  const merged = await mergeThreeWay({ base: liveWriteBase, ours: body, theirs });
  if (merged.kind === 'clean') return { body: merged.merged, liveWriteBase: merged.merged === theirs ? undefined : theirs };
  if (merged.kind === 'too-complex') return null;
  // The writer may have read the saved body and edited those lines: then its body stands, unless it wipes them out.
  return dropsAbsorbedInput({ liveWriteBase, body, theirs }) ? null : asSent;
}

// §6 — shared 400 body for the `/x` ↔ `/x/` twin-creation guard, used by both
// the create and rename paths so the message stays identical.
const pageTwinExistsBody = (twinPath: string) =>
  pageBadRequestBody('PAGE_TWIN_EXISTS', `A page with the opposite trailing slash already exists at ${twinPath}. Portalize it instead.`);

// Structured 400 body shared by both subtree-rename paths (page_id-based and
// path-based). `partial: true` marks a mid-execution best-effort failure.
const renameTreeFailedBody = (message: string, conflicts: { path: string; reasons: string[] }[], partial?: boolean) => ({
  error: { code: 'PAGE_RENAME_TREE_FAILED' as const, message, conflicts, ...(partial ? { partial } : {}) },
});

/** `checkPagesRenamable`'s per-path error map → the non-empty `conflicts[]`. */
const toConflicts = (errorsByPath: Record<string, string[]>): { path: string; reasons: string[] }[] =>
  Object.entries(errorsByPath)
    .filter(([, reasons]) => reasons.length > 0)
    .map(([path, reasons]) => ({ path, reasons }));

// Both HTTP routes must cross this boundary so validation cannot drift to
// after the history command has durably sealed its target set. Replays pass a
// null map because their original preflight already completed before sealing.
type SubtreeRenameResult =
  | { ok: true; outcome: Awaited<ReturnType<typeof subtreeRenameCommand>> & { status: 'completed' } }
  | { ok: false; kind: 'fingerprint-mismatch' }
  | { ok: false; kind: 'validation'; conflicts: { path: string; reasons: string[] }[] }
  | { ok: false; kind: 'execution'; message: string };

/**
 * D-2 singleton convenience — every mutation endpoint in this file returns
 * exactly one Page, so this always resolves to a fixed 3-(or 2-)query
 * bulk-enrichment batch of size 1. List-shaped endpoints (getPage list,
 * listPages) batch multiple Page objects into ONE `populatePageRelationData`
 * call instead of calling this per element (F-2's bulk-query budget).
 */
async function enrichOne(crowi: Crowi, page: PageDocument, requestUser: UserDocument | null): Promise<EnrichedPage> {
  const [enriched] = await populatePageRelationData(crowi, [page], requestUser);
  return enriched;
}

// `Page` isn't an importable singleton (models/page.ts exports a
// crowi-bound factory, `export default (crowi) => {...}`) — it's a local
// `crowi.model('Page')` inside `registerPageRoutes`. So this module-level
// helper takes it as an argument rather than closing over a module import.
async function executeSubtreeRename(
  crowi: Crowi,
  Page: PageModel,
  pathMap: Record<string, string> | null,
  user: UserDocument,
  input: SubtreeRenameInput,
): Promise<SubtreeRenameResult> {
  if (pathMap != null) {
    const [hasError, errorsByPath] = (await Page.checkPagesRenamable(Object.values(pathMap), user)) as [boolean, Record<string, string[]>];
    if (hasError) {
      return { ok: false, kind: 'validation', conflicts: toConflicts(errorsByPath) };
    }
    // A user home page is bound to its username: no member of a subtree may land there either.
    const homeLandings = Object.values(pathMap).filter((path) => !Page.isRenamableName(path));
    if (homeLandings.length > 0) {
      return { ok: false, kind: 'validation', conflicts: homeLandings.map((path) => ({ path, reasons: ['PAGE_INVALID_NAME'] })) };
    }
  }

  try {
    const outcome = await subtreeRenameCommand(crowi, input);
    if (outcome.status === 'fingerprint-mismatch') return { ok: false, kind: 'fingerprint-mismatch' };
    if (outcome.failures.length > 0) {
      return { ok: false, kind: 'execution', message: outcome.failures[0].error };
    }
    return { ok: true, outcome };
  } catch (err) {
    const error = err as Error;
    return { ok: false, kind: 'execution', message: error.message };
  }
}

// RFC-0020 — HTML artifact write-path.
// The pre-write boundary below runs BEFORE the existing Page.createPage /
// Page.updatePage model call, so a rejection here never creates a new
// Revision. Markdown writes never enter it (no snapshot, no ingest call).

const AI_D01_CONTENT_TYPE_INVALID: ArtifactWriteFailure = { ruleId: 'AI-D01', reason: 'CONTENT_TYPE_INVALID', httpStatus: 400 };
const AI_D02_CONTENT_TYPE_CONFLICT: ArtifactWriteFailure = { ruleId: 'AI-D02', reason: 'CONTENT_TYPE_CONFLICT', httpStatus: 400 };

function isArtifactWriteFailure(value: PageContentType | ArtifactWriteFailure): value is ArtifactWriteFailure {
  return typeof value !== 'string';
}

/**
 * AI-D01 — validates the raw `X-Crowi-Page-Content-Type` header value.
 * Exact-lowercase matching happens HERE rather than in the contract's zod
 * schema (kept a permissive `z.string().optional()`): a schema-level enum
 * would route an invalid value through OpenAPIHono's shared `defaultHook`,
 * which collapses request validation failures into a generic
 * `VALIDATION_ERROR` with no `reason`/`ruleId`.
 *
 * `undefined` (header omitted) resolves to `'markdown'` — the POST default.
 * PUT only calls this when the header is present; when omitted it keeps the
 * current Revision's kind instead (see `updatePageRoute`'s handler).
 */
function readArtifactContentTypeDeclaration(value: string | undefined): PageContentType | ArtifactWriteFailure {
  if (value === undefined) return 'markdown';
  if (value === 'markdown' || value === 'artifact') return value;
  return AI_D01_CONTENT_TYPE_INVALID;
}

/**
 * Runs `ingestHtmlArtifact` with the given request-local policy snapshot's
 * `allowWebFonts` / `maxBytes`, decoding the accepted bytes back to a UTF-8
 * string for the existing (string-body) Page/Revision writers.
 */
async function ingestArtifactBodyForWrite(
  input: string,
  source: ArtifactInputSource,
  snapshot: ArtifactPolicySnapshot,
): Promise<string | ArtifactIngestRejection> {
  const options: ArtifactIngestOptions = { source, allowWebFonts: snapshot.allowWebFonts, maxBytes: snapshot.maxBytes };
  const result = await ingestHtmlArtifact(input, options);
  if (!result.ok) return result.rejection;
  return Buffer.from(result.bytes).toString('utf8');
}

/**
 * Debug-log allowlist for a rejected artifact write: reason / ruleId /
 * bounded target / Page id / Revision id only — never the request body,
 * raw header value, or a parser/library message.
 */
function logArtifactWriteRejection(failure: ArtifactWriteFailure, ids: Readonly<{ pageId?: string; revisionId?: string }>): void {
  debug('Artifact write rejected:', { reason: failure.reason, ruleId: failure.ruleId, target: sanitizeArtifactTarget(failure.target), ...ids });
}

type ArtifactPreWriteResult =
  | ArtifactPreWriteAccepted
  | { ok: false; httpStatus: 400 | 413 | 422; body: ArtifactWriteRejection }
  | { ok: false; httpStatus: 500 };

/**
 * The artifact pre-write boundary shared by create/update/revert, called
 * only once the resolved write kind is `artifact`. Resolves exactly ONE
 * request-local policy snapshot (AC-AI-15), gates on delivery configuration
 * (AI-D03), then runs ingest — using the SAME snapshot's `allowWebFonts` /
 * `maxBytes` for both, per the umbrella's "policy snapshot は request につき
 * 1 回" contract. An unexpected throw (`ArtifactInternalError` or anything
 * else) is classified here rather than left to the caller's own catch, so
 * every entry point maps it to the same fixed 500 without ever touching the
 * response/log allowlist.
 */
async function runArtifactPreWrite(
  crowi: Crowi,
  input: string,
  source: ArtifactInputSource,
  ids: Readonly<{ pageId?: string; revisionId?: string }>,
): Promise<ArtifactPreWriteResult> {
  try {
    const snapshot = resolveArtifactPolicySnapshot(crowi);
    if (!isArtifactWriteEnabled(crowi, snapshot)) {
      logArtifactWriteRejection(AI_D03_DELIVERY_NOT_CONFIGURED, ids);
      return { ok: false, httpStatus: 422, body: artifactWriteRejectionBody(AI_D03_DELIVERY_NOT_CONFIGURED) };
    }
    const result = await ingestArtifactBodyForWrite(input, source, snapshot);
    if (typeof result !== 'string') {
      logArtifactWriteRejection(result, ids);
      return { ok: false, httpStatus: result.httpStatus, body: artifactWriteRejectionBody(result) };
    }
    return { ok: true, body: result };
  } catch {
    // Allowlist log only — never the caught error's own message (it may
    // originate from a parser/library dependency).
    debug('Unexpected error in the artifact pre-write boundary:', ids);
    return { ok: false, httpStatus: 500 };
  }
}

type ArtifactModelErrorClassification = { httpStatus: 400; body: ArtifactWriteRejection } | { httpStatus: 500 };

/**
 * Catch-block classification shared by create/update/revert: a
 * `PageContentTypeConflictError` bubbling up from the model layer (a
 * concurrent-write race the pre-write boundary above cannot see) becomes
 * the same structured AI-D02 rejection as the pre-write check, and an
 * `ArtifactInternalError` becomes the fixed 500 — both take priority over
 * each route's own generic error mapping below. Returns `undefined` when
 * `err` is neither, so the caller's own handling continues.
 */
function classifyArtifactModelError(err: unknown, action: string): ArtifactModelErrorClassification | undefined {
  if (err instanceof PageContentTypeConflictError) {
    logArtifactWriteRejection(AI_D02_CONTENT_TYPE_CONFLICT, { pageId: err.pageId });
    return { httpStatus: 400, body: artifactWriteRejectionBody(AI_D02_CONTENT_TYPE_CONFLICT) };
  }
  if (err instanceof ArtifactInternalError) {
    debug(`Unexpected internal artifact error while ${action}`);
    return { httpStatus: 500 };
  }
  return undefined;
}

export const registerPageRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const Page = crowi.model('Page');
  const User = crowi.model('User');
  const Watcher = crowi.model('Watcher');
  const Like = crowi.model('Like');
  const Seen = crowi.model('Seen');
  const Activity = crowi.model('Activity');

  // D-6/F-1: post-write existence guard shared by like/unlike/seen — a
  // hard delete can race between `loadGrantedPage` and the relation
  // write. Primary-pinned (spec D-2/D-6): a secondary read could still
  // see the just-deleted Page as present.
  const pageStillExists = async (pageId: Types.ObjectId): Promise<boolean> => (await Page.countDocuments({ _id: pageId }).read('primary').exec()) > 0;

  // `GET /pages/list`'s portal occupancy: true only when the Page at `path` is a redirect stub the caller may
  // read as a point read. The portal lookup's own read filter drops stubs, so without this a listing could not
  // tell "nothing here" from "a stub the caller can follow" and would offer to create over it. Every other
  // outcome — no Page, a real Page, an unreadable one, a failed read — is false, so a hidden Page is
  // indistinguishable from an absent one.
  const isOccupiedByReadableStub = async (path: string, user: UserDocument): Promise<boolean> => {
    try {
      // eslint-disable-next-line no-restricted-syntax -- decided by authorizePageRead right below; only a boolean leaves this helper
      const page = await Page.findOne({ path }).select(DECISION_PAGE_FIELDS).exec();
      if (!page || page.redirectTo == null) return false;
      return (await authorizePageRead(crowi, page, user._id, 'read', { lifecycle: 'any' })) === 'allow';
    } catch {
      return false;
    }
  };

  // M-4: a new delete / rename / restore needs `manage` on the Page (over every lifecycle, so a trashed Page can be
  // restored). A replay or resume of the caller's own matching operation is the continuation of an accepted request
  // and keeps the re-entry read it already passed; this check is never used to widen that exception.
  const mayManage = async (page: PageDocument, user: UserDocument): Promise<boolean> =>
    (await authorizePageMutation(crowi, page, user._id, 'manage', { lifecycle: 'any' })) === 'allow';
  // The member pages of a new subtree move are each decided at `manage` as the Page they are. A member another
  // operation holds is not decided here: the move reports it as that member's own failure and moves the rest.
  const firstUnmanaged = async (pages: readonly PageDocument[], user: UserDocument): Promise<PageDocument | null> => {
    for (const page of pages) {
      if (page.accessPolicyTransition || isTransitionalPageStatus(page.status)) continue;
      if (!(await mayManage(page, user))) return page;
    }
    return null;
  };

  // RFC-0026 row 8b — the path operations under the activation arm. The arm is read from the boot snapshot; a
  // snapshot that is not loaded throws, and this answers null so the route answers 500 rather than treat an unknown
  // arm as off.
  const readMarkerArm = (): boolean | null => {
    try {
      return getActivationSnapshot(crowi).arms['page-marker-producers'];
    } catch {
      return null;
    }
  };

  /**
   * E-2: whose operation a key names. An old history operation is answered by its own (HEAD) path in the mode it was
   * stored with; a key that names both an old history operation and an authorization operation, each matching its
   * own fingerprint, cannot be resolved and is refused. Otherwise the authorization operation (or a new one) decides.
   */
  const resolveHierarchyOwner = async (input: {
    history: { key: OperationKey; fingerprint: string } | null;
    command: HierarchyCommandName;
    actorId: Types.ObjectId;
    idempotencyKey: string;
    fingerprint: string;
  }): Promise<'history' | 'identity-conflict' | 'hierarchy'> => {
    const history = input.history ? await resolvePageHistoryOperation(crowi, input.history.key, input.history.fingerprint) : { kind: 'miss' as const };
    const authorization = await readAuthorizationOperationByIdentity(crowi, {
      actorKey: input.actorId.toHexString(),
      command: HIERARCHY_OPERATION_COMMANDS[input.command],
      idempotencyKey: input.idempotencyKey,
    });
    const historyMatches = history.kind === 'settled' || history.kind === 'in-flight';
    if (historyMatches && authorization && authorization.requestFingerprint === input.fingerprint) return 'identity-conflict';
    if (historyMatches) return 'history';
    if (history.kind === 'fingerprint-mismatch' && !authorization) return 'history';
    return 'hierarchy';
  };

  /** The confirmation fields an execute body carries, as they enter both its fingerprint and its request. */
  const executeConfirmationOf = (body: Omit<MoveExecuteConfirmation, 'strategy'>): Omit<MoveExecuteConfirmation, 'strategy'> => ({
    previewToken: body.previewToken,
    scopeConfirmationDigest: body.scopeConfirmationDigest,
    confirmDestructive: body.confirmDestructive,
    confirmationDigest: body.confirmationDigest,
    confirmationReason: body.confirmationReason,
  });

  /** The legacy grant only guards `/` under the legacy authority; under the model authority it is inert and `/` follows the root policy. */
  const refusesNonPublicTopPage = (toPath: string, grant: unknown): boolean =>
    readRequestAuthority(crowi).mode !== 'model' && landsNonPublicOnTopPage(toPath, grant);

  /** Run one path operation under the arm; the dispatcher is the shared one, so a request resumes what the sweep would. */
  const runHierarchy = (request: Omit<HierarchyCommandRequest, 'dispatcher'>): Promise<HierarchyCommandOutcome> =>
    executeHierarchyCommand(crowi, { ...request, dispatcher: createAdminAuthorizationDispatcher(crowi) });

  /**
   * A preview's answer: its refusal, a busy topology over the regions it would touch (decided after the root's own
   * visibility), or the plan as the caller may see it.
   */
  const sendHierarchyAnswerOrPreview = async (c: Context, result: MovePlanResult): Promise<Response> => {
    if (!result.ok) return sendHierarchyAnswer(c, answerRefusal(result.refusal));
    const regions = result.plan.command === 'trash' ? [result.plan.rootFrom] : [result.plan.rootFrom, result.plan.rootTo];
    if (await isHierarchyBusy(crowi, regions)) return sendHierarchyAnswer(c, answerRefusal({ status: 409, code: 'AUTHORIZATION_OPERATION_IN_PROGRESS' }));
    return c.json(toMovePreview(result.plan), 200);
  };

  /** How many Pages a subtree operation moved: its member children (none left once their retention ended). */
  const movedCountOf = async (operationId: string): Promise<number> => {
    const children = await listJointChildren(crowi, new Types.ObjectId(operationId));
    return children.filter((child) => child.command === 'hierarchy_subtree_rename_member').length;
  };

  /** E-3: the Page an answer returns is read again under the caller's current READ; none means 404. */
  const readCurrentForAnswer = async (pageId: string, user: UserDocument): Promise<PageDocument | null> => {
    try {
      return (await Page.findPageByIdForReentry(pageId, user)) as PageDocument | null;
    } catch {
      return null;
    }
  };

  /**
   * The Page a completed operation answers with, read again under the caller's current READ (null means 404). A
   * replay is marked on the response.
   */
  const completedPageResponse = async (c: Context, pageId: string, user: UserDocument, replay: boolean) => {
    const current = await readCurrentForAnswer(pageId, user);
    if (!current) return null;
    if (replay) c.header('Idempotency-Replayed', 'true');
    return pageToResponse(await populateAndEnrich(current, user));
  };

  // Mutation-endpoint convenience: `Page.populatePageData` (revision /
  // creator / lastUpdateUser) followed by `enrichOne` (D-2 relation
  // counts) is the shape every single-Page mutation response needs.
  const populateAndEnrich = async (page: PageDocument, requestUser: UserDocument | null): Promise<EnrichedPage> =>
    enrichOne(crowi, await Page.populatePageData(page, null), requestUser);

  // RFC-0010 — per-route scope guards (web sessions hold all scopes, so
  // these only narrow OAuth tokens). Registered before the openapi
  // handlers below so the guard runs first on a matching method + path.
  //
  // `seen` is a *view* side-effect (recording who looked at a page), so
  // it is `pages:read`, not write — matching the read-oriented intent of
  // marking a page seen. `like` / `unlike` / `watch` mutate per-user
  // page relations and are `pages:write`.
  const { readContent, editContent, revertRevision } = PAGE_OPERATION_REQUIREMENTS;
  applyScope(app, getPageRoute, readContent.scope);
  applyScope(app, listPagesRoute, readContent.scope);
  applyScope(app, listPageChildrenRoute, readContent.scope);
  applyScope(app, getSeenUsersRoute, 'pages:read');
  applyScope(app, getWatchStatusRoute, 'pages:read');
  applyScope(app, seenPageRoute, 'pages:read');
  applyScope(app, createPageRoute, 'pages:write');
  applyScope(app, resumePageCreationRoute, 'pages:write');
  applyScope(app, cancelPageCreationRoute, 'pages:write');
  applyScope(app, updatePageRoute, editContent.scope);
  applyScope(app, setPageGrantRoute, 'pages:write');
  applyScope(app, likePageRoute, 'pages:write');
  applyScope(app, unlikePageRoute, 'pages:write');
  // `grantedUsers` is a durable ACL — `pages:write`, not `pages:read` (this
  // is the first of two defense-in-depth layers restricting grant-on-access
  // to web sessions; see `requireWebSessionMiddleware` below).
  applyScope(app, claimPageLinkAccessRoute, 'pages:write');
  applyScope(app, setWatchStatusRoute, 'pages:write');
  applyScope(app, deletePageRoute, 'pages:write');
  applyScope(app, revertDeletedPageRoute, 'pages:write');
  applyScope(app, revertToRevisionRoute, revertRevision.scope);
  applyScope(app, renamePageRoute, 'pages:write');
  applyScope(app, renameSubtreeRoute, 'pages:write');
  applyScope(app, movePagePreviewRoute, 'pages:write');
  applyScope(app, trashPagePreviewRoute, 'pages:write');
  applyScope(app, restorePagePreviewRoute, 'pages:write');

  // feature-restricted-grant-share-banner Phase 1 — grant-on-first-access
  // is confined to web sessions (RFC-0010 `authContext.kind`). This is the
  // SECOND (and authoritative) defense-in-depth layer: web sessions hold
  // `ALL_SCOPES` (middleware/auth.ts), so a `pages:write` OAuth token /
  // PAT would otherwise sail through the scope guard above. Registered
  // BEFORE the rate limiter below so a non-web caller is rejected without
  // ever counting against the per-user rate-limit bucket — otherwise 30
  // rejected OAuth/PAT requests would exhaust that same user's real web
  // session budget (see the middleware registration order right below).
  const requireWebSessionMiddleware = createMiddleware<CrowiHonoBindings>(async (c, next) => {
    if (c.get('authContext').kind !== 'web') {
      return c.json(PAGE_NOT_GRANTED_BODY, 403);
    }
    await next();
  });
  app.use('/pages/link-access', requireWebSessionMiddleware);

  // Per-user rate limit for the claim endpoint — same limiter/middleware
  // shape as `autocomplete.ts` (30 req/min/user; `IdRedirector` fires this
  // only when an invite URL is opened, so real usage is far below budget).
  //
  // The access gate is the Page's random access key, checked by the claim
  // itself; this throttle only caps how many keys one user can try. It is
  // counted in this process when Redis throws, so the cap never disappears.
  const linkAccessRateLimiter = createRateLimiter({
    name: 'page-link-access',
    limit: 30,
    windowMs: 60_000,
    redisClient: crowi.redis ?? null,
    keyspace: resolveRedisKeyspaceIfEnabled(crowi),
    onRedisError: 'local',
  });
  const linkAccessRateLimitMiddleware = withRateLimit({
    limiter: linkAccessRateLimiter,
    wireShape: 'autocomplete-envelope',
    message: () => 'Too many link-access requests. Try again shortly.',
  });
  app.use('/pages/link-access', linkAccessRateLimitMiddleware);

  /**
   * Build the seen-users response from Seen relation rows (D-1). `seenRows`
   * must already be the FULL unbounded set for the page — `seenUsersCount`
   * is this array's length, never a separate (possibly `limit`-shrunk)
   * count query. `limit`, when given, slices the already `_id`-ascending
   * rows (`Seen.findByPageId`'s default sort) BEFORE populating — the
   * final wire order is then whatever `User.findUsersByIds` returns
   * (`createdAt` desc, active-only), independent of the Seen row order.
   */
  const buildSeenUsersResponse = async (seenRows: SeenDocument[], limit?: number) => {
    const seenUsersCount = seenRows.length;

    if (seenUsersCount === 0) {
      return { seenUsers: [] as UserPublic[], seenUsersCount };
    }

    const rowsToFetch = limit !== undefined ? seenRows.slice(0, limit) : seenRows;
    const populated = (await User.findUsersByIds(rowsToFetch.map((row) => row.user))) as UserDocument[];
    return {
      seenUsers: populated.map(toUserPublic),
      seenUsersCount,
    };
  };

  return (
    app
      // --------------------------------------------------------------
      // GET /pages — getPage (path-or-id)
      // --------------------------------------------------------------
      .openapi(getPageRoute, async (c) => {
        const user = c.get('user');
        const { path, page_id, revision_id } = c.req.valid('query');

        debug('getPage called with:', { path, page_id, revision_id, userId: user._id });

        if (!path && !page_id) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        try {
          let page: PageDocument | null = null;
          // The snapshot that authorized the body also decides the operation flags below, so the request resolves one.
          const capture: { handle?: ModelAccessHandle } = {};
          const directRead = { ...DIRECT_READ, onAuthorized: (handle: ModelAccessHandle | null) => void (capture.handle = handle ?? undefined) };

          // page_id takes precedence over path (legacy controller order). A live Page the caller may not read
          // answers 403: it occupies its path whether or not it is shown, so this read cannot hide it.
          if (page_id) {
            page = await Page.findPageByIdAndGrantedUser(page_id, user, directRead);
          } else if (path) {
            page = await Page.findPage(path, user, revision_id || null, false, directRead);
          }

          if (!page) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }

          // Decided on the document the read returned (its captured evidence), never on the enriched copy.
          // The relation counts write only likerCount / seenUsersCount / isLiked, which the access projection never reads.
          const [accessById, enrichedPage] = await Promise.all([
            readCallerAccessForPages(crowi, [page], user._id, callerCredentialOf(c), undefined, capture.handle),
            enrichOne(crowi, page, user),
          ]);
          const access = accessById.get(page._id.toHexString()) ?? null;
          const pageResponse = pageToResponse(enrichedPage, { withMeta: true, withRenderedAst: true, access });

          // On-the-fly fallback for legacy revisions — one pipeline run
          // produces both meta + renderedAst, stored values win on merge.
          // RFC-0020 §1 — artifact HTML must never reach the Markdown
          // renderer; the selected Revision's own kind decides, not the
          // Page's top-level hint (current/historical/portal detail alike).
          if (pageResponse.revision && isPopulatedRevision(page.revision) && (page.revision.contentType ?? 'markdown') === 'markdown') {
            const { meta, renderedAst, renderedAstArtifactKey } = await computeRevisionRenderArtifactsAsync(
              crowi,
              page.revision.meta,
              page.revision.renderedAst,
              page.revision.body,
              actorFromUser(user),
              page.revision.rendererVersion,
              page._id?.toString(),
            );
            pageResponse.revision.meta = meta;
            // RFC-0023 §9 — envelope for `X-Crowi-Ast-Version: 1`
            // declarants, verbatim bare Root for everyone else.
            pageResponse.revision.renderedAst = pickRenderedAstShape(c.get('astVersion'), renderedAst) as Revision['renderedAst'];
            pageResponse.revision.renderedAstArtifactKey = renderedAstArtifactKey;
          }
          varyOnAstVersion(c);

          // Fire-and-forget recently-viewed touch — Redis hiccups must
          // not block the page read.
          crowi.lru.add(user._id.toString(), page._id.toString())?.catch?.((err: unknown) => {
            debug('lru.add failed (non-fatal):', err);
          });

          if (hasProjectedRevision(pageResponse)) {
            return c.json({ page: pageResponse }, 200);
          }
          // Legacy data: an authorized page whose current Revision is gone is still served 200 with `revision`
          // omitted, which the strict schema (required revision) does not describe. Keep that wire, not an error.
          return c.json({ page: pageResponse as PageWithRevisionAndCallerAccess }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error fetching page:', error.message);

          if (error.message === 'Page not found' || error.name === 'Crowi:Page:NotFound') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          if (error.message === 'Page is not granted for the user') {
            return c.json(PAGE_NOT_GRANTED_BODY, 403);
          }
          // feature-live-page-sync-reconcile — anything else (e.g. a
          // transient `computeRevisionRenderArtifactsAsync` / renderer
          // failure) is a genuine server error, not a not-found. Collapsing
          // it into 404 used to make a page that failed to RENDER look like
          // a page that doesn't EXIST — a client reconciling its cache
          // against this endpoint (read-side soft-refresh) would wrongly
          // treat a live, readable page as deleted. Return 500 so callers
          // can tell "try again" from "gone" apart.
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // GET /pages/list — listPages
      // --------------------------------------------------------------
      .openapi(listPagesRoute, async (c) => {
        const user = c.get('user');
        const { path, user: userParam, limit, offset, include_deleted, sort, order, revision_id, path_prefix } = c.req.valid('query');
        // Mongoose sort direction: 1 ascending, -1 descending.
        const sortDir = order === 'asc' ? 1 : -1;

        // Combination / range checks that a single-field schema cannot
        // express. They run before any DB read, in a fixed order with fixed
        // messages (the input is never echoed back).
        if (path_prefix !== undefined) {
          const reject = (message: string) => c.json({ error: { code: 'VALIDATION_ERROR' as const, message } }, 400);
          if (path !== undefined || userParam !== undefined || revision_id !== undefined) {
            return reject('path_prefix cannot be combined with path, user, or revision_id');
          }
          if (include_deleted) {
            return reject('path_prefix does not support include_deleted=true');
          }
          const L = LIST_PAGES_PREFIX_LIMIT;
          const O = LIST_PAGES_PREFIX_OFFSET;
          if (!Number.isSafeInteger(limit) || limit < L.min || limit > L.max) {
            return reject(`limit must be an integer between ${L.min} and ${L.max}`);
          }
          if (!Number.isSafeInteger(offset) || offset < O.min || offset > O.max) {
            return reject(`offset must be an integer between ${O.min} and ${O.max}`);
          }
        }

        // Force-enable include_deleted for /trash and /trash/<sub> requests so
        // the legacy deletedPageListShow semantics are preserved even when
        // the client omits the query flag.
        const isTrashPath = !!path && (path === '/trash' || path.startsWith('/trash/'));
        const includeDeletedPage = include_deleted || isTrashPath;

        debug('listPages called with:', { path, user: userParam, limit, offset, includeDeletedPage, userId: user._id });

        try {
          let pages: PageDocument[] = [];
          let portalPage: PageDocument | null = null;
          // §4 — when listing a portal path (`/foo/`) that has no portal
          // document of its own, surface the content page sitting at the
          // stripped path (`/foo`) so the list view can offer "portalize
          // this page" instead of "Create Portal". Mutually exclusive with
          // `portalPage`. Only ever set in the path branch below.
          let contentPage: PageDocument | null = null;
          // feature-profile-stats-and-page-total — the exact count of
          // `pages`' full (unpaginated) set, always set below regardless of
          // which branch runs. Each branch's count query shares the SAME
          // match conditions as its `find()`, so `total` never drifts from
          // what the client can actually page through.
          let total = 0;
          // Whether a redirect stub the caller may read sits at the listed path itself. Only the portal-bearing
          // branches (a path outside trash, and the root) ever set it; everywhere else, and on any failure, the
          // answer is false, the same as an absent or unreadable Page.
          let portalPathOccupied = false;

          // The listing and its count share one viewer; the portal / content lookups share a second, created
          // only by the branches that show them, on the listing viewer's snapshot rather than a second resolution.
          const listViewer = await readViewer(crowi, user._id, 'read', { lifecycle: includeDeletedPage ? 'any' : 'live' });
          // Memoized: the portal and content pages are projected with the very viewer object that selected them.
          let portalViewerOnce: Promise<PageViewer> | null = null;
          const portalViewer = () => {
            portalViewerOnce ??= readViewer(crowi, user._id, 'read', { lifecycle: 'any' }, listViewer);
            return portalViewerOnce;
          };

          if (userParam) {
            // List pages by creator.
            const targetUser = await User.findById(userParam);
            if (!targetUser) {
              return c.json(
                {
                  pages: [],
                  pager: { prev: null, next: null, offset: 0 },
                  portalPage: null,
                  total: 0,
                  portalPathOccupied: false,
                },
                200,
              );
            }

            // The creator listing keeps its own createdAt-desc order
            // (the profile surface has no sort control); the `sort`/`order`
            // query only drives the path + root directory listings below.
            // `find` and `count` share `creatorPageListMatch` — the same
            // match `findListByCreator` builds internally — and run in
            // parallel (no id-exclusion dependency in this branch).
            const creatorMatch = creatorPageListMatch(targetUser._id, listViewer);
            const [rawPages, creatorTotal] = await Promise.all([
              Page.findListByCreator(targetUser, { limit, offset, select: PAGE_LIST_PAGE_SELECT }, listViewer),
              Page.countDocuments(creatorMatch),
            ]);
            pages = (await Page.populate(rawPages, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
            total = creatorTotal;
          } else if (path && path !== '/') {
            // List pages by path. /trash subtrees skip findPortalPage to
            // mirror the legacy deletedPageListShow which always rendered
            // with page=null.
            //
            // portalPage / contentPage must be resolved BEFORE the pages
            // find+count below: their ids need to fold into the SAME match
            // both queries share (via `excludeIds` — see
            // `readStartWithPageListMatch`), or a to-be-dropped row would still
            // count against `skip`/`limit`, silently shrinking
            // `pages.length` below `limit` while more rows remain — which
            // collapses `pager.next` to `null` one page too early even
            // though `total` is still correct. `total` must equal the final
            // `pages` set exactly, so the same ids are excluded from both.
            const viewer = isTrashPath ? null : await portalViewer();
            const rawPortalPage = viewer ? await Page.findPortalPage(path, viewer, revision_id || null) : null;
            portalPage = rawPortalPage ? ((await Page.populate(rawPortalPage, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as PageDocument) : null;

            // §4 — a portal path (`/foo/`) with no portal document but a
            // content page at the stripped path (`/foo`): resolve that
            // content page (grant/draft-respecting; not-found → null) so the
            // client can offer to portalize it. Skipped for /trash and when
            // a real portal already exists (the two are exclusive).
            if (viewer && !portalPage && path.endsWith('/')) {
              const strippedPath = path.replace(/\/+$/, '');
              if (strippedPath !== '') {
                const rawContentPage = await Page.findPortalPage(strippedPath, viewer, null);
                contentPage = rawContentPage
                  ? ((await Page.populate(rawContentPage, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as PageDocument)
                  : null;
              }
            }

            if (viewer) portalPathOccupied = await isOccupiedByReadableStub(path, user);

            // `find` and `count` run in parallel and share the exact same
            // match: `findListByStartWith` builds it internally via
            // `readStartWithPageListMatch(path, listViewer, { excludeIds })`
            // — the same call made here for `count` — the same precedent as
            // the creator branch above sharing `creatorPageListMatch`.
            const excludedIds = [portalPage?._id, contentPage?._id].filter((id): id is Types.ObjectId => id != null);
            const [rawPages, pathTotal] = await Promise.all([
              Page.findListByStartWith(path, listViewer, { limit, offset, sort, desc: sortDir, excludeIds: excludedIds, select: PAGE_LIST_PAGE_SELECT }),
              Page.countDocuments(readStartWithPageListMatch(path, listViewer, { excludeIds: excludedIds })),
            ]);
            pages = (await Page.populate(rawPages, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as unknown as PageDocument[];
            total = pathTotal;
          } else {
            // List all pages the user can access (including path='/'): the
            // list viewer's read filter alone, whose lifecycle already says
            // whether trash is listed, narrowed by a literal prefix (escaped,
            // start-anchored, case-sensitive) when one was requested.
            const baseConditions = {
              $and: [listViewer.readFilter, ...(path_prefix !== undefined ? [{ path: new RegExp(`^${escapeRegExp(path_prefix)}`) }] : [])],
            };

            // Same rationale as the path-prefix branch above: `portalPage`
            // must be resolved before the pages find/count so its id can
            // fold into the SAME match both share via `_id: $nin` —
            // otherwise skip/limit would count the to-be-dropped portal row
            // against `limit`, desyncing `pages.length` from
            // `pager.next`/`total`. `path === '/'` is the only case in this
            // branch that can resolve a `portalPage` (the path-omitted case
            // leaves it `null`, so `conditions` below falls back to
            // `baseConditions` unchanged).
            if (path === '/') {
              const rawPortalPage = await Page.findPortalPage(path, await portalViewer(), revision_id || null);
              portalPage = rawPortalPage ? ((await Page.populate(rawPortalPage, [{ path: 'creator' }, { path: 'lastUpdateUser' }])) as PageDocument) : null;
              portalPathOccupied = await isOccupiedByReadableStub(path, user);
            }

            const conditions = portalPage ? { ...baseConditions, _id: { $nin: [portalPage._id] } } : baseConditions;
            const [rawPages, rootTotal] = await Promise.all([
              // R-C: each row's revision is its own canonical pointer, attached only when reachable for it.
              Page.find(conditions)
                .select(PAGE_LIST_PAGE_SELECT)
                .sort({ [sort]: sortDir })
                .skip(offset)
                .limit(limit)
                .populate('creator')
                .populate('lastUpdateUser')
                .exec()
                .then((found) => populateCanonicalRevisions(crowi, found, { author: true, select: PAGE_LIST_REVISION_SELECT })),
              Page.countDocuments(conditions),
            ]);
            pages = rawPages;
            total = rootTotal;
          }

          // The portal document of the listed path is surfaced separately
          // as `portalPage` (rendered as the portal card / fallback
          // header) — it must not also appear as a child row (its link
          // would be a no-op: it's the page you're already on). Both
          // branches above now exclude `portalPage`/`contentPage` ids at
          // the match level (`_id: $nin`, shared with `count`) precisely so
          // this never has anything to remove; these filters stay only as a
          // defence-in-depth belt-and-suspenders in case a future branch
          // resolves either page without threading the exclusion through.
          if (portalPage) {
            const portalId = String(portalPage._id);
            pages = pages.filter((page) => String(page._id) !== portalId);
          }
          if (contentPage) {
            const contentId = String(contentPage._id);
            pages = pages.filter((page) => String(page._id) !== contentId);
          }

          // F-2: one batched enrichment call for every Page object this
          // response carries (`pages` + `portalPage` + `contentPage`) —
          // never one call per page. Positions are known (pages first,
          // then portal, then content) so the result is split back by
          // slicing rather than re-deriving an id map; `populatePageRelationData`
          // guarantees the returned array mirrors the input 1:1 in order.
          const relationTargets: PageDocument[] = [...pages];
          const portalIndex = portalPage ? relationTargets.push(portalPage) - 1 : -1;
          const contentIndex = contentPage ? relationTargets.push(contentPage) - 1 : -1;
          const enrichedTargets = await populatePageRelationData(crowi, relationTargets, user);
          const enrichedPages = enrichedTargets.slice(0, pages.length);
          const enrichedPortalPage = portalIndex >= 0 ? enrichedTargets[portalIndex] : null;
          const enrichedContentPage = contentIndex >= 0 ? enrichedTargets[contentIndex] : null;

          const credential = callerCredentialOf(c);
          const report = createCallerAccessNullReporter();
          const portalTargets = [portalPage, contentPage].filter((page): page is PageDocument => page !== null);
          const [listAccess, portalAccess] = await Promise.all([
            pages.length > 0 ? projectViewerCallerAccess(crowi, listViewer, pages, credential, report) : EMPTY_ACCESS,
            portalTargets.length > 0
              ? portalViewer().then((viewer) => projectViewerCallerAccess(crowi, viewer, portalTargets, credential, report))
              : EMPTY_ACCESS,
          ]);
          const accessOf = (map: ReadonlyMap<string, PageCallerAccess | null>, page: PageDocument | null) =>
            page ? (map.get(page._id.toHexString()) ?? null) : null;

          const pageResponses = enrichedPages.map((page, i) => pageToListRowResponse(page, accessOf(listAccess, pages[i])));
          // The portal document is rendered as a full page (PageContent)
          // by the web client, so — unlike the list rows — it needs
          // `renderedAst`. Mirror the getPage detail path: emit meta +
          // renderedAst and run the on-the-fly fallback so legacy /
          // version-mismatched revisions still render instead of getting
          // stuck on the "Rendering…" placeholder. List rows stay lean
          // (no renderedAst) as before.
          const portalPageResponse = enrichedPortalPage
            ? pageToResponse(enrichedPortalPage, { withMeta: true, withRenderedAst: true, access: accessOf(portalAccess, portalPage) })
            : null;
          // RFC-0020 §1 — same Markdown-only gate as the getPage detail path.
          if (
            portalPageResponse?.revision &&
            portalPage &&
            isPopulatedRevision(portalPage.revision) &&
            (portalPage.revision.contentType ?? 'markdown') === 'markdown'
          ) {
            const { meta, renderedAst, renderedAstArtifactKey } = await computeRevisionRenderArtifactsAsync(
              crowi,
              portalPage.revision.meta,
              portalPage.revision.renderedAst,
              portalPage.revision.body,
              actorFromUser(user),
              portalPage.revision.rendererVersion,
              portalPage._id?.toString(),
            );
            portalPageResponse.revision.meta = meta;
            // RFC-0023 §9 — same negotiation as the getPage detail path.
            portalPageResponse.revision.renderedAst = pickRenderedAstShape(c.get('astVersion'), renderedAst) as Revision['renderedAst'];
            portalPageResponse.revision.renderedAstArtifactKey = renderedAstArtifactKey;
          }
          varyOnAstVersion(c);

          // §4 — content page emitted lean (no renderedAst): the client uses
          // it only to drive the portalize banner (id / path / revision id),
          // never to render the page body.
          const contentPageResponse = enrichedContentPage ? pageToResponse(enrichedContentPage, { access: accessOf(portalAccess, contentPage) }) : null;

          const prev = offset > 0 ? Math.max(0, offset - limit) : null;
          const next = pages.length === limit ? offset + limit : null;

          return c.json(
            {
              pages: pageResponses,
              pager: { prev, next, offset },
              portalPage: portalPageResponse,
              contentPage: contentPageResponse,
              total,
              portalPathOccupied,
              ...(path_prefix !== undefined ? { appliedPathPrefix: path_prefix } : {}),
            },
            200,
          );
        } catch {
          // Fixed text only: the exception may carry query or page data.
          debug('Error listing pages');
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // GET /pages/children — listPageChildren (sidebar tree)
      // --------------------------------------------------------------
      .openapi(listPageChildrenRoute, async (c) => {
        const user = c.get('user');
        const { path, depth } = c.req.valid('query');
        debug('listPageChildren called with:', { path, depth, userId: user._id });
        try {
          const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'live' });
          const credential = callerCredentialOf(c);
          const report = createCallerAccessNullReporter();
          // Never rejects: a failure here nulls the output nodes' access and must not reach the scan catch below.
          const projectAccess = async (pageIds: readonly Types.ObjectId[]): Promise<ReadonlyMap<string, PageCallerAccess | null>> => {
            try {
              const rows = await Page.find({ _id: { $in: pageIds }, $and: [viewer.readFilter] })
                .select(DECISION_PAGE_FIELDS)
                .lean<Record<string, unknown>[]>()
                .exec();
              const projected = await projectViewerCallerAccess(crowi, viewer, rows, credential, report);
              return new Map(pageIds.map((id) => [id.toHexString(), projected.get(id.toHexString()) ?? null]));
            } catch (err) {
              report('reread-failed', err);
              return new Map(pageIds.map((id) => [id.toHexString(), null]));
            }
          };
          const children = await Page.findChildSegments(path, viewer, depth, { projectAccess });
          return c.json({ children }, 200);
        } catch (err) {
          // Mirror listPages: a scan error collapses to an empty tree
          // rather than 500 — the sidebar is non-critical chrome.
          debug('Error listing page children:', (err as Error).message);
          return c.json({ children: [] }, 200);
        }
      })
      // --------------------------------------------------------------
      // POST /pages — createPage
      // --------------------------------------------------------------
      .openapi(createPageRoute, async (c) => {
        const user = c.get('user');
        const { path, body, grant } = c.req.valid('json');

        // RFC-0020 AI-D01 — resource-independent (doesn't touch the DB), so
        // validated before every other check, INCLUDING this handler's own
        // call-log below: `path` is fully author-controlled, and logging it
        // ahead of AI-D01 would put arbitrary author content into the debug
        // log for a request this handler is about to reject outright
        // (AC-AI-9's log allowlist covers the whole rejected request, not
        // just the rejection envelope itself). Header omitted -> 'markdown'.
        const declaredContentType = readArtifactContentTypeDeclaration(c.req.header('x-crowi-page-content-type'));
        if (isArtifactWriteFailure(declaredContentType)) {
          logArtifactWriteRejection(declaredContentType, {});
          return c.json(artifactWriteRejectionBody(declaredContentType), declaredContentType.httpStatus);
        }

        if (grant !== undefined && !VALID_GRANTS.includes(grant)) {
          return c.json(INVALID_GRANT_BODY, 400);
        }

        // Draft creation (draft.ts:91) and rename (:1028) both reject a
        // path containing a literal '+' via `Page.isCreatableName` before
        // touching the DB. This route was missing that check, so a page
        // with a literal '+' in its path could be created even though the
        // web's `+`-as-encoded-space contract (`pagePathToHref` /
        // `decodePagePathFromUrl`) means such a page is unreachable by
        // URL for anyone but its creator.
        const normalizedCreatePath = Page.normalizePath(path);
        if (!Page.isCreatableName(normalizedCreatePath)) {
          return c.json(pageBadRequestBody('PAGE_INVALID_NAME', `Cannot create a page at this path (${normalizedCreatePath})`), 400);
        }

        try {
          // Decided before any lookup, so a caller who may not create here gets one answer whatever occupies the
          // path or its trailing-slash twin.
          if ((await authorizeCreateScope(crowi, normalizedCreatePath, user._id)) !== 'allow') {
            return c.json(pageBadRequestBody('PAGE_EXISTS', 'Page exists'), 400);
          }

          // A Page the caller cannot see at the path still occupies it: `findPage` answers not-found for it
          // even under `ignoreNotFound`, and the create is refused the same way as for a visible one.
          let existing: PageDocument | null;
          try {
            existing = await Page.findPage(normalizedCreatePath, user, null, /* ignoreNotFound */ true);
          } catch (lookupErr) {
            if ((lookupErr as Error).name !== 'Crowi:Page:NotFound') throw lookupErr;
            return c.json(pageBadRequestBody('PAGE_EXISTS', 'Page exists'), 400);
          }
          if (existing !== null) {
            return c.json(pageBadRequestBody('PAGE_EXISTS', 'Page exists'), 400);
          }

          // §6 — block the `/x` ↔ `/x/` double-state: refuse to create a
          // page whose trailing-slash twin already exists as a real page.
          // eslint-disable-next-line no-restricted-syntax -- trailing-slash twin occupancy check; only the twin's path reaches the response
          const twin = await Page.findExistingTwin(normalizedCreatePath);
          if (twin) {
            return c.json(pageTwinExistsBody(twin.path), 400);
          }

          // RFC-0010 — record the edit channel (web / oauth / pat) so the
          // history view can flag API-token edits.
          const createOptions: Omit<CreatePageOptions, 'creation'> = { editVia: c.get('authContext').kind, contentType: declaredContentType };
          if (grant !== undefined) createOptions.grant = grant;

          // RFC-0020 — a new Page is always pointerless, so there is no
          // "current kind" to conflict with (AI-D02 never applies here).
          // Only the delivery gate (AI-D03) and ingest run, and only for
          // kind=artifact; Markdown never resolves a policy snapshot.
          let acceptedBody = body;
          if (declaredContentType === 'artifact') {
            const preWrite = await runArtifactPreWrite(crowi, body, 'author', {});
            if (!preWrite.ok) {
              return preWrite.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(preWrite.body, preWrite.httpStatus);
            }
            acceptedBody = preWrite.body;
            createOptions.artifactPreWrite = preWrite;
          }

          // M-2: the user creates as themself; the model checks the creation scope before the insert and again at the seed.
          const created = await Page.createPage(normalizedCreatePath, acceptedBody, user, { ...createOptions, creation: userPageCreation(user._id) });
          // The path (author-controlled) reaches the debug log only once the
          // request has been durably saved, so a request rejected by the
          // delivery gate, ingest or the save boundary never logs it.
          debug('createPage called with:', { path: normalizedCreatePath, grant, userId: user._id });
          if (getActivationSnapshot(crowi).arms['page-marker-producers']) {
            // A hierarchy creation's response projects the Page only while the caller can read it now; otherwise the
            // created receipt names the id and nothing else.
            const readable = await Page.findPageByIdAndGrantedUser(created._id, user).catch(() => null);
            if (!readable) return c.json(creationReceiptBody(created._id), 200);
          }
          return c.json({ page: pageToResponse(await enrichOne(crowi, created, user)) }, 200);
        } catch (err) {
          if (isAuthorizationFrozenError(err)) return c.json(AUTHORIZATION_FROZEN_BODY, 409);
          if (err instanceof CreationNotPublishedError) {
            if (err.kind === 'pending') return c.json(creationPendingBody(err.pageId), 202);
            return c.json(creationConflictBody(err.kind, err.pageId), 409);
          }
          const classified = classifyArtifactModelError(err, 'creating page');
          if (classified) {
            return classified.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(classified.body, classified.httpStatus);
          }
          const error = err as Error;
          debug('Error creating page: %s', error.name);

          if (error.message === 'Cannot create non existent user page.') {
            return c.json(pageBadRequestBody('NON_EXISTENT_USER_PAGE', error.message), 400);
          }
          // Both 'existed path' and 'not granted' collapse to PAGE_EXISTS
          // — the latter is a stricter-grant race we must not leak.
          if (error.message === 'Cannot create new page to existed path' || error.message === 'Page is not granted for the user') {
            return c.json(pageBadRequestBody('PAGE_EXISTS', 'Page exists'), 400);
          }
          return c.json(pageBadRequestBody('PAGE_CREATE_FAILED', error.message || 'Failed to create page'), 400);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/{pageId}/creation/resume — publish the caller's own accepted creation (C-4a)
      // --------------------------------------------------------------
      .openapi(resumePageCreationRoute, async (c) => {
        const user = c.get('user');
        const { pageId } = c.req.valid('param');
        try {
          const outcome = await finishHierarchyCreation(crowi, { pageId: new Types.ObjectId(pageId), requester: { kind: 'author', actorId: user._id } });
          switch (outcome.kind) {
            case 'created':
            case 'published':
              return c.json(creationReceiptBody(outcome.pageId), 200);
            case 'pending':
              return c.json(creationPendingBody(outcome.pageId), 202);
            case 'scope-changed':
            case 'path-conflict':
            case 'cancelled':
              return c.json(creationConflictBody(outcome.kind, outcome.pageId), 409);
            case 'denied':
            case 'not-found':
              return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
        } catch (err) {
          debug('resumePageCreation failed: %s', (err as Error).name);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // DELETE /pages/{pageId}/creation — cancel the caller's own accepted creation (C-4a)
      // --------------------------------------------------------------
      .openapi(cancelPageCreationRoute, async (c) => {
        const user = c.get('user');
        const { pageId } = c.req.valid('param');
        try {
          const outcome = await cancelHierarchyCreation(crowi, { pageId: new Types.ObjectId(pageId), requester: { kind: 'author', actorId: user._id } });
          switch (outcome.kind) {
            case 'cancelled':
              return c.json(creationCancelledBody(outcome.pageId), 200);
            case 'published':
            case 'indeterminate':
              return c.json(creationConflictBody('not-cancellable', outcome.pageId), 409);
            case 'not-found':
              return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
        } catch (err) {
          debug('cancelPageCreation failed: %s', (err as Error).name);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // PUT /pages — updatePage
      // --------------------------------------------------------------
      .openapi(updatePageRoute, async (c) => {
        const user = c.get('user');
        const { page_id, body, revision_id } = c.req.valid('json');

        debug('updatePage called with:', { page_id, revision_id, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(pageBadRequestBody('PAGE_UPDATE_FAILED', 'Invalid page id'), 400);
        }
        const pageId = new Types.ObjectId(page_id);
        // A `revision_id` that is not even an id cannot be the base: it is a stale lock like any other mismatch.
        const lock = revision_id === undefined ? undefined : isValidObjectId(revision_id) ? new Types.ObjectId(revision_id) : new Types.ObjectId();

        try {
          // M-1 / W-1: one attempt, one snapshot. The lock, the kind and the write are all decided against the
          // base the attempt began from; nothing the handler read earlier is used.
          const outcome = await withPageWriteAuthorization(
            crowi,
            { pageId, actorId: user._id, level: editContent.level, revisionId: lock, contentTypeHeader: c.req.header('x-crowi-page-content-type') },
            async (attempt) => {
              let acceptedBody = body;
              let artifactPreWrite: ArtifactPreWriteAccepted | undefined;
              let liveWriteBase: string | undefined;
              const editVia = c.get('authContext').kind;
              if (attempt.contentType === 'artifact') {
                const preWrite = await runArtifactPreWrite(crowi, body, 'author', { pageId: page_id });
                if (!preWrite.ok) return { kind: 'artifact-rejected' as const, preWrite };
                acceptedBody = preWrite.body;
                artifactPreWrite = preWrite;
              } else {
                const userId = user._id.toHexString();
                const live = await crowi.collabAttachment?.writeLive({ pageId: page_id, userId, body, expectedRevisionId: revision_id ?? null, editVia });
                if (live && live.kind !== 'not-live') return { kind: 'live' as const, result: live };
                const merged = await mergeOverLiveWrite(crowi, attempt.evidence, { body, userId, editVia });
                if (merged === null) return { kind: 'merge-conflict' as const };
                ({ body: acceptedBody, liveWriteBase } = merged);
              }
              const updated = await Page.updatePage(attempt.contextFor(attempt.contentType), acceptedBody, user, {
                editVia,
                artifactPreWrite,
                liveWriteBase,
              });
              return { kind: 'updated' as const, page: updated };
            },
          );
          switch (outcome.kind) {
            case 'not-found':
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            case 'denied':
              return outcome.refusal ? c.json(PAGE_WRITE_NOT_GRANTED_BODY, 403) : c.json(PAGE_NOT_FOUND_BODY, 404);
            case 'revision-conflict':
              return c.json(pageRevisionConflictBody(), 409);
            case 'content-type-invalid':
              logArtifactWriteRejection(AI_D01_CONTENT_TYPE_INVALID, { pageId: page_id });
              return c.json(artifactWriteRejectionBody(AI_D01_CONTENT_TYPE_INVALID), 400);
            case 'content-type-conflict':
              logArtifactWriteRejection(AI_D02_CONTENT_TYPE_CONFLICT, { pageId: page_id });
              return c.json(artifactWriteRejectionBody(AI_D02_CONTENT_TYPE_CONFLICT), 400);
            case 'write-conflict':
              return c.json(pageBadRequestBody('PAGE_UPDATE_FAILED', PAGE_WRITE_RETRY_MESSAGE), 400);
          }
          const { value } = outcome;
          if (value.kind === 'artifact-rejected') {
            const { preWrite } = value;
            return preWrite.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(preWrite.body, preWrite.httpStatus);
          }
          if (value.kind === 'merge-conflict') return c.json(pageLiveEditConflictBody(), 409);
          let written: PageDocument;
          if (value.kind === 'live') {
            const { result } = value;
            switch (result.kind) {
              case 'stale':
              case 'save-conflict':
                return c.json(pageRevisionConflictBody(), 409);
              case 'conflict':
                return c.json(pageLiveEditConflictBody(), 409);
              case 'applied-unsaved':
                return c.json(pageLiveWriteNotSavedBody(), 503);
            }
            const saved = result.page ?? ((await Page.findPageByIdForReentry(page_id, user)) as PageDocument | null);
            if (!saved) return c.json(PAGE_NOT_FOUND_BODY, 404);
            written = saved;
          } else {
            written = value.page;
          }
          // W-1c: the committed snapshot of this attempt; only relation counts from other collections are added.
          return c.json({ page: pageToResponse(await enrichOne(crowi, written, user)) }, 200);
        } catch (err) {
          const classified = classifyArtifactModelError(err, 'updating page');
          if (classified) {
            return classified.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(classified.body, classified.httpStatus);
          }
          const error = err as Error;
          debug('Error updating page: %s', error.name);
          return c.json(pageBadRequestBody('PAGE_UPDATE_FAILED', error.message || 'Failed to update page'), 400);
        }
      })
      // --------------------------------------------------------------
      // PUT /pages/grant — setPageGrant
      // --------------------------------------------------------------
      .openapi(setPageGrantRoute, async (c) => {
        const user = c.get('user');
        const { page_id, grant } = c.req.valid('json');

        debug('setPageGrant called with:', { page_id, grant, userId: user._id });

        if (!VALID_GRANTS.includes(grant)) {
          return c.json(INVALID_GRANT_BODY, 400);
        }

        if (!isValidObjectId(page_id)) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        try {
          // M-3: `manage` on the Page, through the visibility operation (D-3). The edit channel (web / oauth / pat)
          // becomes the `visibility_changed` event's `source`.
          const outcome = await runLegacyVisibilityOperation(crowi, {
            pageId: new Types.ObjectId(page_id),
            actorId: user._id,
            toGrant: grant,
            source: c.get('authContext').kind,
          });
          if (outcome.kind === 'not-found') return c.json(PAGE_NOT_FOUND_BODY, 404);
          if (outcome.kind === 'retry') return c.json(pageBadRequestBody('PAGE_GRANT_UPDATE_FAILED', PAGE_GRANT_RETRY_MESSAGE), 400);
          if (outcome.kind === 'top-page-public-only') return c.json(TOP_PAGE_GRANT_PUBLIC_ONLY_BODY, 400);
          // feature-restricted-grant-share-banner §6 — the new visibility resets `grantedUsers`, so the search
          // index is refreshed too (fire-and-forget, tracked so the test harness can drain it).
          crowi.trackSideEffect(indexPageInSearchById(crowi, page_id));
          const populated = await populateAndEnrich(outcome.page, user);
          return c.json({ page: pageToResponse(populated) }, 200);
        } catch (err) {
          if (isAuthorizationFrozenError(err)) return c.json(AUTHORIZATION_FROZEN_BODY, 409);
          const error = err as Error;
          debug('Error updating page grant: %s', error.name);
          return c.json(pageBadRequestBody('PAGE_GRANT_UPDATE_FAILED', PAGE_GRANT_RETRY_MESSAGE), 400);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/seen — seenPage (idempotent via Seen.add upsert)
      // --------------------------------------------------------------
      .openapi(seenPageRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('json');

        debug('seenPage called with:', { page_id, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) return c.json(PAGE_NOT_FOUND_BODY, 404);

        const { document: seenDoc } = await Seen.add(loaded.page._id, user._id);

        // D-6/F-1: delete/insert race — the Page may have been hard-deleted
        // between `loadGrantedPage` and this write.
        if (!(await pageStillExists(loaded.page._id))) {
          if (seenDoc != null) await Seen.removeByPageId(loaded.page._id);
          throw new Error('Page not found (deleted during seen)');
        }

        // AC-13: this is a read-back of the write this same request just
        // made — primary-pinned, unlike the separate GET /pages/seen-users
        // request (F-1).
        const seenRows = await Seen.findByPageId(loaded.page._id, { readPreference: 'primary' });
        return c.json(await buildSeenUsersResponse(seenRows), 200);
      })
      // --------------------------------------------------------------
      // GET /pages/seen-users — getSeenUsers
      // --------------------------------------------------------------
      .openapi(getSeenUsersRoute, async (c) => {
        const user = c.get('user');
        const { page_id, limit } = c.req.valid('query');

        debug('getSeenUsers called with:', { page_id, limit, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const seenRows = await Seen.findByPageId(loaded.page._id);
        return c.json(await buildSeenUsersResponse(seenRows, limit), 200);
      })
      // --------------------------------------------------------------
      // POST /pages/like — likePage (D-1 atomic upsert via Like.add)
      // --------------------------------------------------------------
      .openapi(likePageRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('json');

        debug('likePage called with:', { page_id, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const { document: likeDoc, inserted } = await Like.add(loaded.page._id, user._id);

        // D-6/F-1: delete/insert race guard, unconditional (transition or
        // not) — every outlet that returns a Page must pass through this.
        if (!(await pageStillExists(loaded.page._id))) {
          if (likeDoc != null) await Like.remove(loaded.page._id, user._id);
          throw new Error('Page not found (deleted during like)');
        }

        if (inserted) {
          // D-1: narrow (not close) the like/unlike interleaving window —
          // re-confirm the row is still there, primary-pinned, immediately
          // before creating the Activity. If an unlike raced ahead of us,
          // skip Activity creation (there is nothing to notify about).
          const stillLiked = await Like.existsByPageAndUser(loaded.page._id, user._id, { readPreference: 'primary' });
          if (stillLiked) {
            try {
              await Activity.createByPageLike(loaded.page, user);
            } catch (err) {
              debug('Activity create (like) failed:', (err as Error).message);
            }
          }
        }

        const enriched = await populateAndEnrich(loaded.page, user);
        return c.json({ page: pageToResponse(enriched) }, 200);
      })
      // --------------------------------------------------------------
      // POST /pages/unlike — unlikePage
      // --------------------------------------------------------------
      .openapi(unlikePageRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('json');

        debug('unlikePage called with:', { page_id, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const { removed } = await Like.remove(loaded.page._id, user._id);

        // D-6/F-1: unlike deletes a row, so there is nothing of THIS
        // request's own to compensate — just detect and propagate.
        if (!(await pageStillExists(loaded.page._id))) {
          throw new Error('Page not found (deleted during unlike)');
        }

        if (removed) {
          try {
            await Activity.removeByPageUnlike(loaded.page, user);
          } catch (err) {
            debug('Activity remove (unlike) failed:', (err as Error).message);
          }
        }

        const enriched = await populateAndEnrich(loaded.page, user);
        return c.json({ page: pageToResponse(enriched) }, 200);
      })
      // --------------------------------------------------------------
      // POST /pages/link-access — claimPageLinkAccess (grant-on-first-
      // access for GRANT_RESTRICTED pages). ONLY caller: `IdRedirector`.
      // Web-session + scope enforcement already happened in the
      // middlewares registered above — nothing to check here (single
      // authoritative enforcement point).
      // --------------------------------------------------------------
      .openapi(claimPageLinkAccessRoute, async (c) => {
        const user = c.get('user');
        const { page_id, access } = c.req.valid('json');

        debug('claimPageLinkAccess called with:', { page_id, userId: user._id });

        try {
          const { page, granted } = await Page.findPageByIdForSharedLinkAccess(page_id, user, access);

          // Only reindex when a write actually happened — public / creator
          // / already-granted pass-through calls make zero ACL changes, so
          // there is nothing new for the search index to reflect.
          // `indexPageInSearchById` re-reads fresh from Mongo, so it always
          // indexes the just-committed `grantedUsers`, not this in-memory
          // snapshot. Tracked via `trackSideEffect` so tests can
          // `drainSideEffects()` before asserting on the search driver.
          if (granted) {
            crowi.trackSideEffect(indexPageInSearchById(crowi, page_id));
          }

          const populated = await populateAndEnrich(page, user);
          const pageResponse = pageToResponse(populated);
          if (hasProjectedRevision(pageResponse)) {
            return c.json({ page: pageResponse, granted }, 200);
          }
          // Legacy data: a granted page whose seeded Revision is gone still answers 200 with `revision` omitted
          // (the grant already happened), which the strict schema does not describe. Keep that wire, not an error.
          return c.json({ page: pageResponse as PageWithRevision, granted }, 200);
        } catch (err) {
          if (isAuthorizationFrozenError(err)) return c.json(AUTHORIZATION_FROZEN_BODY, 409);
          const error = err as Error;
          debug('Error claiming page link access: %s', error.name);

          if (error.message === 'Page not found' || error.name === 'Crowi:Page:NotFound') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          if (error.message === 'Page is not granted for the user') {
            return c.json(PAGE_NOT_GRANTED_BODY, 403);
          }
          if (error.name === 'Crowi:Page:LinkShareUnavailable') {
            return c.json(PAGE_LINK_SHARE_UNAVAILABLE_BODY, 403);
          }
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }
      })
      // --------------------------------------------------------------
      // GET /pages/watch — getWatchStatus
      // --------------------------------------------------------------
      .openapi(getWatchStatusRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('query');

        debug('getWatchStatus called with:', { page_id, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        // feature-watch-autosubscribe — watch state is now exactly the
        // presence of a WATCH watcher row. Participation auto-creates one
        // (events/page.ts + comment handler), so the previous derive-from-
        // getNotificationTargetUsers fallback is no longer needed.
        const watcher = await Watcher.findByUserIdAndTargetId(user._id, loaded.page._id);
        return c.json({ watching: watcher ? watcher.isWatching() : false }, 200);
      })
      // --------------------------------------------------------------
      // PUT /pages/watch — setWatchStatus (2-state: WATCH / IGNORE)
      // --------------------------------------------------------------
      .openapi(setWatchStatusRoute, async (c) => {
        const user = c.get('user');
        const { page_id, watching } = c.req.valid('json');

        debug('setWatchStatus called with:', { page_id, watching, userId: user._id });

        if (!isValidObjectId(page_id)) {
          return c.json(INVALID_PAGE_ID_BODY, 400);
        }
        const loaded = await loadGrantedPage(Page, page_id, user);
        if ('error' in loaded) {
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const status = watching ? Watcher.STATUS_WATCH : Watcher.STATUS_IGNORE;
        await Watcher.watchByPageId(user._id, loaded.page._id, status);
        return c.json({ watching }, 200);
      })
      // --------------------------------------------------------------
      // DELETE /pages — deletePage (soft / hard with completely=true)
      // --------------------------------------------------------------
      .openapi(deletePageRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        const { page_id, revision_id, completely } = body;

        debug('deletePage called with:', { page_id, revision_id, completely, userId: user._id });

        const armOn = readMarkerArm();

        if (armOn === null) return c.json(INTERNAL_ERROR_BODY, 500);

        // RFC-0026 D-1: under the arm a hard delete is an operation with an optional Idempotency-Key (one is made up
        // when none is sent). A resend of the same key and body resumes it even after the Page is gone.
        if (armOn && completely === true) {
          const header = c.req.header('idempotency-key');
          if (header !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(header)) {
            return c.json(pageBadRequestBody('PAGE_DELETE_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
          }
          if (!isValidObjectId(page_id)) return c.json(PAGE_NOT_FOUND_BODY, 404);
          try {
            const idempotencyKey = header ?? `hard-delete-${randomUUID()}`;
            const fingerprint = hierarchyRequestFingerprint({ command: 'hard-delete', page_id: String(page_id) });
            const existing = header
              ? await readAuthorizationOperationByIdentity(crowi, {
                  actorKey: user._id.toHexString(),
                  command: HIERARCHY_OPERATION_COMMANDS['hard-delete'],
                  idempotencyKey,
                })
              : null;
            // The snapshot the first completion answers with: the Page as this request was allowed to delete it.
            let snapshot: PageDocument | null = null;
            if (!existing) {
              try {
                snapshot = (await Page.findPageByIdAndGrantedUser(page_id, user)) as PageDocument | null;
              } catch {
                return c.json(PAGE_NOT_FOUND_BODY, 404);
              }
              if (!snapshot) return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            const outcome = await runHierarchy({
              command: 'hard-delete',
              actor: user,
              idempotencyKey,
              fingerprint,
              source: toPageHistoryEventSource(c.get('authContext')?.kind),
              pageId: new Types.ObjectId(page_id),
              oldPath: null,
              newPath: null,
              includeDescendants: false,
              createRedirect: false,
              strategy: null,
            });
            if (outcome.kind === 'completed') {
              // Only the request that deleted it answers with the Page; a later resend finds nothing to show.
              if (!snapshot || outcome.replay) return c.json(PAGE_NOT_FOUND_BODY, 404);
              const enrichedDeleted = await enrichOne(crowi, snapshot, user);
              return c.json({ page: pageToResponse(enrichedDeleted) }, 200);
            }
            return sendHierarchyAnswer(c, answerOutcome(outcome)) as never;
          } catch (err) {
            debug('Error hard-deleting page under the arm: %s', (err as Error).name);
            return c.json(INTERNAL_ERROR_BODY, 500);
          }
        }

        try {
          // Hard delete has no Idempotency-Key / operation record of its own
          // to resume through, so it stays behind the granted-user read: a
          // page mid rename/trash/restore must stay hidden here rather than
          // be destroyed out from under that other operation. Only the
          // (idempotent, resumable) soft-delete path below needs the re-entry
          // read.
          const pageData = (
            completely === true ? await Page.findPageByIdAndGrantedUser(page_id, user) : await Page.findPageByIdForReentry(page_id, user)
          ) as PageDocument | null;
          if (!pageData) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }

          if (completely === true) {
            if (!(await mayManage(pageData, user))) return c.json(PAGE_NOT_FOUND_BODY, 404);
            // Hard delete bypasses the revision check (legacy parity).
            await Page.completelyDeletePage(pageData, user, {
              deletion: { mode: 'user_hard_delete', actor: user._id },
            });
            // The document is gone from Mongo; echo the in-memory snapshot
            // so the client knows what was deleted. `completelyDeletePage`
            // has already run the Like/Seen best-effort cleanup, so this
            // enrichment call reflects that (typically 0/0/false).
            const enrichedDeleted = await enrichOne(crowi, pageData, user);
            return c.json({ page: pageToResponse(enrichedDeleted) }, 200);
          }

          if (revision_id && !pageData.isUpdatable(revision_id)) {
            return c.json(pageRevisionConflictBody(), 409);
          }

          // RFC-0021 Phase 2c-2a — soft delete runs as a recorded operation.
          // The hard branch above returns before this and is untouched.
          const trashKey = c.req.header('idempotency-key');
          if (!trashKey) {
            return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
          }
          if (!IDEMPOTENCY_KEY_PATTERN.test(trashKey)) {
            return c.json(pageBadRequestBody('PAGE_DELETE_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
          }

          const trashSource = toPageHistoryEventSource(c.get('authContext')?.kind);
          const trashFingerprint = createHash('sha256')
            .update(JSON.stringify({ page_id: String(pageData._id), completely: false }))
            .digest('hex');
          const trashKeyTuple = { actor: user._id, command: 'trash' as const, idempotencyKey: trashKey };

          // RFC-0026: under the arm a new trash is an authorization operation; an old history operation keeps its path.
          if (armOn) {
            const fingerprint = hierarchyRequestFingerprint({
              command: 'trash',
              page_id: String(pageData._id),
              ...executeConfirmationOf(body),
            });
            const owner = await resolveHierarchyOwner({
              history: { key: trashKeyTuple, fingerprint: trashFingerprint },
              command: 'trash',
              actorId: user._id,
              idempotencyKey: trashKey,
              fingerprint,
            });
            if (owner === 'identity-conflict') return c.json(hierarchyConflictBody('OPERATION_IDENTITY_CONFLICT'), 409);
            if (owner === 'hierarchy') {
              const outcome = await runHierarchy({
                command: 'trash',
                actor: user,
                idempotencyKey: trashKey,
                fingerprint,
                source: trashSource,
                pageId: pageData._id,
                oldPath: null,
                newPath: null,
                includeDescendants: false,
                createRedirect: true,
                strategy: null,
                ...executeConfirmationOf(body),
              });
              if (outcome.kind === 'completed') {
                const page = await completedPageResponse(c, String(pageData._id), user, outcome.replay);
                if (!page) return c.json(PAGE_NOT_FOUND_BODY, 404);
                return c.json({ page }, 200);
              }
              return sendHierarchyAnswer(c, answerOutcome(outcome)) as never;
            }
          }
          const inProgressBody = { error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } };
          const keyConflictBody = {
            error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' },
          };
          const trashIncompleteBody = {
            error: {
              code: 'PAGE_TRANSITION_INCOMPLETE' as const,
              message: 'The page was moved but the delete did not finish. Ask an administrator to run the page-history repair.',
            },
          };

          const replayTrash = async (operation: { result?: { status: string; code?: string; message?: string } | null }) => {
            if (operation.result?.status === 'failed') {
              const code = operation.result.code ?? 'PAGE_TRANSITION_INCOMPLETE';
              return c.json({ error: { code, message: operation.result.message ?? 'The delete did not complete.' } } as never, 400);
            }
            // eslint-disable-next-line no-restricted-syntax -- re-read of the page this request already authorized via findPageByIdForReentry
            const current = (await Page.findById(pageData._id)) as PageDocument | null;
            if (!current) return c.json(PAGE_NOT_FOUND_BODY, 404);
            if (isTransitionalPageStatus(current.status)) return c.json(inProgressBody, 409);
            const populatedReplay = await populateAndEnrich(current, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedReplay) }, 200);
          };

          // A record with no result yet: this delivery's own earlier attempt
          // may still be running, or it crashed between `enterTransition` and
          // `exitTransition`. Re-running the command is safe — same input,
          // same operationId, so `runPageTransition` resumes rather than
          // re-entering. Rebuilt from the RECORD, not `pageData`: by now the
          // page may already be sitting at `toPath`.
          const resumeTrash = async (operation: PageHistoryOperationDocument) => {
            if (operation.page == null || operation.fromPath == null || operation.toPath == null) {
              return c.json(inProgressBody, 409);
            }
            // eslint-disable-next-line no-restricted-syntax -- the operation record is keyed on the actor and the authorized page_id, so this is the page already authorized
            const resumedPage = (await Page.findById(operation.page)) as PageDocument | null;
            if (!resumedPage) {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            const resumedOutcome = await trashPageCommand(crowi, {
              page: resumedPage,
              fromPath: operation.fromPath,
              toPath: operation.toPath,
              fromStatus: operation.fromStatus ?? null,
              fromStatusPresent: operation.fromStatusPresent === true,
              operationId: operation.operationId,
              actor: user._id,
              user,
              source: operation.source ?? trashSource,
            });
            if (resumedOutcome.status === 'owned-elsewhere' || resumedOutcome.status === 'contended') return c.json(inProgressBody, 409);
            if (resumedOutcome.status === 'page-missing') {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            if (resumedOutcome.status === 'incomplete') return c.json(trashIncompleteBody, 400);
            if (await hasOperationCompletionEvidence(crowi, operation)) {
              await completeOperation(crowi, operation.operationId, { status: 'succeeded' });
            }
            crowi.trackSideEffect(indexPageInSearchById(crowi, String(operation.page)));
            const populatedResumed = await populateAndEnrich(resumedOutcome.page, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedResumed) }, 200);
          };

          const trashResolution = await resolvePageHistoryOperation(crowi, trashKeyTuple, trashFingerprint);
          if (trashResolution.kind === 'fingerprint-mismatch') return c.json(keyConflictBody, 409);
          if (trashResolution.kind === 'settled') return replayTrash(trashResolution.operation);
          if (trashResolution.kind === 'in-flight') return resumeTrash(trashResolution.operation);

          // No record for THIS key exists (`miss`), yet the page is already
          // transitional — that is genuinely someone else's move in progress,
          // not this caller's to resume.
          if (isTransitionalPageStatus(pageData.status)) return c.json(inProgressBody, 409);
          if (!(await mayManage(pageData, user))) return c.json(PAGE_NOT_FOUND_BODY, 404);

          // Only a first delivery validates deletability, for the same reason
          // rename resolves first: a replay runs against a page already sitting
          // in `/trash/`, where the answer would differ.
          const isNonExistentUserPage = await Page.isNonExistentUserPage(pageData.path);
          if (!Page.isDeletableName(pageData.path) && !isNonExistentUserPage) {
            return c.json(pageBadRequestBody('PAGE_DELETE_FAILED', 'Page is not deletable.'), 400);
          }

          const trashOperationId = randomUUID();
          const trashCreated = await createPageHistoryOperation(crowi, {
            ...trashKeyTuple,
            operationId: trashOperationId,
            requestFingerprint: trashFingerprint,
            page: pageData._id,
            fromPath: pageData.path,
            toPath: Page.getDeletedPageName(pageData.path),
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            toStatus: STATUS_DELETED,
            createRedirect: true,
            source: trashSource,
          });
          if (trashCreated.kind === 'lost') {
            if (trashCreated.resolution.kind === 'fingerprint-mismatch') return c.json(keyConflictBody, 409);
            if (trashCreated.resolution.kind === 'settled') return replayTrash(trashCreated.resolution.operation);
            return c.json(inProgressBody, 409);
          }

          const trashOutcome = await trashPageCommand(crowi, {
            page: pageData,
            fromPath: pageData.path,
            toPath: Page.getDeletedPageName(pageData.path),
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            operationId: trashOperationId,
            actor: user._id,
            user,
            source: trashSource,
          });

          if (trashOutcome.status === 'owned-elsewhere' || trashOutcome.status === 'contended') return c.json(inProgressBody, 409);
          if (trashOutcome.status === 'page-missing') {
            await completeOperation(crowi, trashOperationId, { status: 'moot' });
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          if (trashOutcome.status === 'incomplete') return c.json(trashIncompleteBody, 400);

          if (await hasOperationCompletionEvidence(crowi, trashCreated.operation)) {
            await completeOperation(crowi, trashOperationId, { status: 'succeeded' });
          }
          // Soft delete does not flow through a page event (see the
          // corrected comment in events/page.ts's onDelete), so nothing
          // else removes this now-trashed page from the search index.
          // Fire-and-forget, symmetric with the claim / setPageGrant
          // reindex calls above; tracked via `trackSideEffect` so tests can
          // `drainSideEffects()` before asserting on the search driver.
          crowi.trackSideEffect(indexPageInSearchById(crowi, page_id));
          const populated = await populateAndEnrich(trashOutcome.page, user);
          return c.json({ page: pageToResponse(populated) }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error deleting page:', error.message);

          if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          return c.json(pageBadRequestBody('PAGE_DELETE_FAILED', error.message || 'Failed to delete page'), 400);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/revert — revertDeletedPage
      // --------------------------------------------------------------
      .openapi(revertDeletedPageRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        const { page_id } = body;

        debug('revertDeletedPage called with:', { page_id, userId: user._id });

        const armOn = readMarkerArm();

        if (armOn === null) return c.json(INTERNAL_ERROR_BODY, 500);

        try {
          const pageData = (await Page.findPageByIdForReentry(page_id, user)) as PageDocument | null;
          if (!pageData) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }

          // RFC-0021 Phase 2c-2a — restore runs as a recorded operation.
          const restoreKey = c.req.header('idempotency-key');
          if (!restoreKey) {
            return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
          }
          if (!IDEMPOTENCY_KEY_PATTERN.test(restoreKey)) {
            return c.json(pageBadRequestBody('PAGE_REVERT_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
          }

          const restoreSource = toPageHistoryEventSource(c.get('authContext')?.kind);
          const restoreFingerprint = createHash('sha256')
            .update(JSON.stringify({ page_id: String(pageData._id) }))
            .digest('hex');
          const restoreKeyTuple = { actor: user._id, command: 'restore' as const, idempotencyKey: restoreKey };

          // RFC-0026: under the arm a new restore is an authorization operation; an old history operation keeps its path.
          if (armOn) {
            const fingerprint = hierarchyRequestFingerprint({
              command: 'restore',
              page_id: String(pageData._id),
              ...executeConfirmationOf(body),
            });
            const owner = await resolveHierarchyOwner({
              history: { key: restoreKeyTuple, fingerprint: restoreFingerprint },
              command: 'restore',
              actorId: user._id,
              idempotencyKey: restoreKey,
              fingerprint,
            });
            if (owner === 'identity-conflict') return c.json(hierarchyConflictBody('OPERATION_IDENTITY_CONFLICT'), 409);
            if (owner === 'hierarchy') {
              const outcome = await runHierarchy({
                command: 'restore',
                actor: user,
                idempotencyKey: restoreKey,
                fingerprint,
                source: restoreSource,
                pageId: pageData._id,
                oldPath: null,
                newPath: null,
                includeDescendants: false,
                createRedirect: false,
                strategy: null,
                ...executeConfirmationOf(body),
              });
              if (outcome.kind === 'completed') {
                const page = await completedPageResponse(c, String(pageData._id), user, outcome.replay);
                if (!page) return c.json(PAGE_NOT_FOUND_BODY, 404);
                return c.json({ page }, 200);
              }
              return sendHierarchyAnswer(c, answerOutcome(outcome)) as never;
            }
          }
          const restoreInProgress = { error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } };
          const restoreKeyConflict = {
            error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' },
          };
          const restoreIncompleteBody = {
            error: {
              code: 'PAGE_TRANSITION_INCOMPLETE' as const,
              message: 'The page was moved but the restore did not finish. Ask an administrator to run the page-history repair.',
            },
          };

          const replayRestore = async (operation: { result?: { status: string; code?: string; message?: string } | null }) => {
            if (operation.result?.status === 'failed') {
              const code = operation.result.code ?? 'PAGE_TRANSITION_INCOMPLETE';
              return c.json({ error: { code, message: operation.result.message ?? 'The restore did not complete.' } } as never, 400);
            }
            // eslint-disable-next-line no-restricted-syntax -- re-read of the page this request already authorized via findPageByIdForReentry
            const current = (await Page.findById(pageData._id)) as PageDocument | null;
            if (!current) return c.json(PAGE_NOT_FOUND_BODY, 404);
            if (isTransitionalPageStatus(current.status)) return c.json(restoreInProgress, 409);
            const populatedReplay = await populateAndEnrich(current, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedReplay) }, 200);
          };

          // A record with no result yet: this delivery's own earlier attempt
          // may still be running, or it crashed between `enterTransition` and
          // `exitTransition`. Re-running the command is safe — same input,
          // same operationId, so `runPageTransition` resumes rather than
          // re-entering. Rebuilt from the RECORD, not `pageData`: by now the
          // page may already be sitting at `toPath`.
          const resumeRestore = async (operation: PageHistoryOperationDocument) => {
            if (operation.page == null || operation.fromPath == null || operation.toPath == null) {
              return c.json(restoreInProgress, 409);
            }
            // eslint-disable-next-line no-restricted-syntax -- the operation record is keyed on the actor and the authorized page_id, so this is the page already authorized
            const resumedPage = (await Page.findById(operation.page)) as PageDocument | null;
            if (!resumedPage) {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            const resumedOutcome = await restorePageCommand(crowi, {
              page: resumedPage,
              fromPath: operation.fromPath,
              toPath: operation.toPath,
              fromStatus: operation.fromStatus ?? null,
              fromStatusPresent: operation.fromStatusPresent === true,
              operationId: operation.operationId,
              actor: user._id,
              source: operation.source ?? restoreSource,
            });
            if (resumedOutcome.status === 'owned-elsewhere' || resumedOutcome.status === 'contended') return c.json(restoreInProgress, 409);
            if (resumedOutcome.status === 'page-missing') {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            if (resumedOutcome.status === 'incomplete') return c.json(restoreIncompleteBody, 400);
            if (await hasOperationCompletionEvidence(crowi, operation)) {
              await completeOperation(crowi, operation.operationId, { status: 'succeeded' });
            }
            const populatedResumed = await populateAndEnrich(resumedOutcome.page, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedResumed) }, 200);
          };

          const restoreResolution = await resolvePageHistoryOperation(crowi, restoreKeyTuple, restoreFingerprint);
          if (restoreResolution.kind === 'fingerprint-mismatch') return c.json(restoreKeyConflict, 409);
          if (restoreResolution.kind === 'settled') return replayRestore(restoreResolution.operation);
          if (restoreResolution.kind === 'in-flight') return resumeRestore(restoreResolution.operation);

          // No record for THIS key exists (`miss`), yet the page is already
          // transitional — that is genuinely someone else's move in progress.
          // Checked BEFORE the destructive destination cleanup below so a
          // normal request never touches it while the page is mid-move.
          if (isTransitionalPageStatus(pageData.status)) return c.json(restoreInProgress, 409);
          if (!(await mayManage(pageData, user))) return c.json(PAGE_NOT_FOUND_BODY, 404);

          // First delivery only: clear the destination. This is destructive and
          // deliberately sits BEFORE the operation record exists — if it fails
          // partway, nothing was recorded, and the exposure is identical to the
          // legacy restore's (the stub is gone, the page is still in the trash,
          // and asking again finds no occupant). A replay short-circuits above,
          // so it never re-runs against a page that already came back.
          const restorable = restoreDestinationOf({ path: pageData.path, status: pageData.status ?? null });
          if (!restorable.ok) return c.json(PAGE_NOT_FOUND_BODY, 404);
          const restoreToPath = restorable.toPath;
          if (await Page.isNonExistentUserPage(restoreToPath)) {
            return c.json(pageBadRequestBody('PAGE_REVERT_FAILED', 'Cannot revert non existent user page.'), 400);
          }
          if (refusesNonPublicTopPage(restoreToPath, pageData.grant)) return c.json(TOP_PAGE_GRANT_PUBLIC_ONLY_BODY, 400);
          // findPageByPath throws on a miss, and an empty destination is the
          // normal case when no redirect stub was left behind.
          // eslint-disable-next-line no-restricted-syntax -- restore-target occupancy check; only redirectTo is inspected and no body is returned
          const occupant = (await Page.findOne({ path: restoreToPath })) as PageDocument | null;
          if (occupant != null) {
            // Only the stub this page's own delete left behind may be removed.
            // Anything else means the data is inconsistent and is not ours to
            // destroy.
            if (occupant.redirectTo !== pageData.path) {
              return c.json(
                pageBadRequestBody('PAGE_REVERT_FAILED', 'The new page of to revert is exists and the redirect path of the page is not the deleted page.'),
                400,
              );
            }
            // Internal repair, not a user-facing hard delete — no prompt. Only this stub goes: the other redirects that
            // point at the original path lead to the Page that is coming back, and stay (RFC-0026 L-2).
            await removeRestoreOccupantStub(crowi, occupant, user);
          }

          const restoreOperationId = randomUUID();
          const restoreCreated = await createPageHistoryOperation(crowi, {
            ...restoreKeyTuple,
            operationId: restoreOperationId,
            requestFingerprint: restoreFingerprint,
            page: pageData._id,
            fromPath: pageData.path,
            toPath: restoreToPath,
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            toStatus: STATUS_PUBLISHED,
            createRedirect: false,
            source: restoreSource,
          });
          if (restoreCreated.kind === 'lost') {
            if (restoreCreated.resolution.kind === 'fingerprint-mismatch') return c.json(restoreKeyConflict, 409);
            if (restoreCreated.resolution.kind === 'settled') return replayRestore(restoreCreated.resolution.operation);
            return c.json(restoreInProgress, 409);
          }

          const restoreOutcome = await restorePageCommand(crowi, {
            page: pageData,
            fromPath: pageData.path,
            toPath: restoreToPath,
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            operationId: restoreOperationId,
            actor: user._id,
            source: restoreSource,
          });

          if (restoreOutcome.status === 'owned-elsewhere' || restoreOutcome.status === 'contended') return c.json(restoreInProgress, 409);
          if (restoreOutcome.status === 'page-missing') {
            await completeOperation(crowi, restoreOperationId, { status: 'moot' });
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          if (restoreOutcome.status === 'incomplete') return c.json(restoreIncompleteBody, 400);

          if (await hasOperationCompletionEvidence(crowi, restoreCreated.operation)) {
            await completeOperation(crowi, restoreOperationId, { status: 'succeeded' });
          }
          const populated = await populateAndEnrich(restoreOutcome.page, user);
          return c.json({ page: pageToResponse(populated) }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error reverting deleted page:', error.message);

          if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          return c.json(pageBadRequestBody('PAGE_REVERT_FAILED', error.message || 'Failed to revert deleted page'), 400);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/revert-to-revision — revertToRevision
      //
      // Restore the page's body to one of its PAST revisions by stacking
      // that body as a NEW revision on top of the current latest. This is
      // non-destructive: the whole history is preserved, and the revert is
      // always applied on top of the server-side latest (no optimistic-lock
      // 409 — if someone else updated the page since the caller opened the
      // old version, the revert lands on top of that newer revision rather
      // than conflicting). Page.updatePage handles prepareRevision →
      // pushRevision → pageEvent.emit('update', …, true), so notify / collab
      // fan-out comes for free.
      // --------------------------------------------------------------
      .openapi(revertToRevisionRoute, async (c) => {
        const user = c.get('user');
        const { page_id, revision_id } = c.req.valid('json');

        debug('revertToRevision called with:', { page_id, revision_id, userId: user._id });

        if (!isValidObjectId(revision_id)) {
          return c.json(pageBadRequestBody('PAGE_REVERT_TO_REVISION_FAILED', 'Invalid revision id'), 400);
        }

        if (!isValidObjectId(page_id)) {
          return c.json(pageBadRequestBody('PAGE_REVERT_TO_REVISION_FAILED', 'Invalid page id'), 400);
        }
        const pageId = new Types.ObjectId(page_id);
        const targetId = new Types.ObjectId(revision_id);

        try {
          // M-1: an edit of this Page. The Revision to revert TO is read only after the edit was authorized, and only
          // when it belongs to this Page and is reachable in the very snapshot the attempt began from (R-A); a
          // missing, foreign or unreachable id is the route's 404.
          const outcome = await withPageWriteAuthorization(crowi, { pageId, actorId: user._id, level: revertRevision.level }, async (attempt) => {
            const target = await findReachableRevision(crowi, targetId, attempt.evidence);
            if (!target) return { kind: 'target-missing' as const };

            // RFC-0020 §1 — a revert stacks the historical body verbatim, so its kind must be the Page's settled kind
            // (the base Revision's own, never the `Page.contentType` hint); a Page with no pointer takes the target's.
            const targetContentType: PageContentType = validatedStoredContentType(target.contentType, `revertToRevision: Revision ${target._id}`);
            if (attempt.baseContentType !== null && targetContentType !== attempt.baseContentType) {
              return { kind: 'kind-conflict' as const, revisionId: String(target._id) };
            }

            // Only an artifact target is re-validated through the ingest boundary (source: 'stored-revision').
            let acceptedBody = target.body;
            let artifactPreWrite: ArtifactPreWriteAccepted | undefined;
            if (targetContentType === 'artifact') {
              const preWrite = await runArtifactPreWrite(crowi, target.body, 'stored-revision', { pageId: page_id, revisionId: String(target._id) });
              if (!preWrite.ok) return { kind: 'artifact-rejected' as const, preWrite };
              acceptedBody = preWrite.body;
              artifactPreWrite = preWrite;
            }
            const updated = await Page.updatePage(attempt.contextFor(targetContentType), acceptedBody, user, {
              editVia: c.get('authContext').kind,
              artifactPreWrite,
            });
            return { kind: 'updated' as const, page: updated };
          });
          switch (outcome.kind) {
            case 'not-found':
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            case 'denied':
              return outcome.refusal ? c.json(PAGE_WRITE_NOT_GRANTED_BODY, 403) : c.json(PAGE_NOT_FOUND_BODY, 404);
            case 'content-type-conflict':
              logArtifactWriteRejection(AI_D02_CONTENT_TYPE_CONFLICT, { pageId: page_id });
              return c.json(artifactWriteRejectionBody(AI_D02_CONTENT_TYPE_CONFLICT), 400);
            case 'write-conflict':
              return c.json(pageBadRequestBody('PAGE_REVERT_TO_REVISION_FAILED', PAGE_WRITE_RETRY_MESSAGE), 400);
            case 'revision-conflict':
            case 'content-type-invalid':
              // Neither is requested by a revert; listed so the switch stays exhaustive.
              return c.json(pageBadRequestBody('PAGE_REVERT_TO_REVISION_FAILED', 'Failed to revert page to revision'), 400);
          }
          const value = outcome.value;
          if (value.kind === 'target-missing') return c.json(PAGE_NOT_FOUND_BODY, 404);
          if (value.kind === 'kind-conflict') {
            logArtifactWriteRejection(AI_D02_CONTENT_TYPE_CONFLICT, { pageId: page_id, revisionId: value.revisionId });
            return c.json(artifactWriteRejectionBody(AI_D02_CONTENT_TYPE_CONFLICT), 400);
          }
          if (value.kind === 'artifact-rejected') {
            return value.preWrite.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(value.preWrite.body, value.preWrite.httpStatus);
          }
          return c.json({ page: pageToResponse(await enrichOne(crowi, value.page, user)) }, 200);
        } catch (err) {
          const classified = classifyArtifactModelError(err, 'reverting page to revision');
          if (classified) {
            return classified.httpStatus === 500 ? c.json(INTERNAL_ERROR_BODY, 500) : c.json(classified.body, classified.httpStatus);
          }
          const error = err as Error;
          debug('Error reverting page to revision: %s', error.name);
          return c.json(pageBadRequestBody('PAGE_REVERT_TO_REVISION_FAILED', error.message || 'Failed to revert page to revision'), 400);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/move-preview, /pages/trash-preview, /pages/restore-preview
      //
      // RFC-0026 M: what a path operation would do, decided as its execute decides it, and nothing written. Counts
      // cover only Pages the caller can read. Under model authority the answer carries the token, the strategies and
      // the confirmations an execute needs; under legacy authority it is informational.
      // --------------------------------------------------------------
      .openapi(movePagePreviewRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        try {
          const byId = 'page_id' in body;
          if (byId && !isValidObjectId(body.page_id)) return c.json(INVALID_PAGE_ID_BODY, 400);
          const newPath = Page.normalizePath(body.new_path);
          const result = await buildMovePreview(crowi, {
            actor: user,
            pageId: byId ? new Types.ObjectId(body.page_id) : null,
            oldPath: byId ? null : body.old_path,
            newPath,
            includeDescendants: byId ? body.include_descendants === true : true,
            createRedirect: body.create_redirect === true,
            strategy: body.strategy ?? null,
          });
          return sendHierarchyAnswerOrPreview(c, result) as never;
        } catch (err) {
          debug('movePagePreview failed: %s', (err as Error).name);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      .openapi(trashPagePreviewRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('json');
        try {
          if (!isValidObjectId(page_id)) return c.json(INVALID_PAGE_ID_BODY, 400);
          const result = await buildTrashPreview(crowi, { actor: user, pageId: new Types.ObjectId(page_id) });
          return sendHierarchyAnswerOrPreview(c, result) as never;
        } catch (err) {
          debug('trashPagePreview failed: %s', (err as Error).name);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      .openapi(restorePagePreviewRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('json');
        try {
          if (!isValidObjectId(page_id)) return c.json(INVALID_PAGE_ID_BODY, 400);
          const result = await buildRestorePreview(crowi, { actor: user, pageId: new Types.ObjectId(page_id) });
          return sendHierarchyAnswerOrPreview(c, result) as never;
        } catch (err) {
          debug('restorePagePreview failed: %s', (err as Error).name);
          return c.json(INTERNAL_ERROR_BODY, 500);
        }
      })
      // --------------------------------------------------------------
      // POST /pages/rename — renamePage
      // --------------------------------------------------------------
      .openapi(renamePageRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        const { page_id, new_path, revision_id, create_redirect, include_descendants } = body;

        debug('renamePage called with:', { page_id, new_path, revision_id, create_redirect, include_descendants, userId: user._id });

        const subtreeIdempotencyKey = include_descendants ? c.req.header('idempotency-key') : undefined;
        if (include_descendants && !subtreeIdempotencyKey) {
          return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
        }
        if (subtreeIdempotencyKey && !IDEMPOTENCY_KEY_PATTERN.test(subtreeIdempotencyKey)) {
          return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
        }

        // Normalise the destination path first so obviously-bad inputs
        // are rejected without touching the DB.
        const newPagePath = Page.normalizePath(new_path);
        const newPageIsPortal = newPagePath.endsWith('/');

        // Destination must be a creatable name and must not be a user
        // home page (`/user/<name>`) — that path is username-bound and
        // can't be hijacked by renaming another page onto it.
        if (!Page.isCreatableName(newPagePath) || !Page.isRenamableName(newPagePath)) {
          return c.json(pageBadRequestBody('PAGE_INVALID_NAME', `Cannot rename to this page name (${newPagePath})`), 400);
        }

        const armOn = readMarkerArm();

        if (armOn === null) return c.json(INTERNAL_ERROR_BODY, 500);

        // RFC-0026: under the arm a new move is an authorization operation driven by the topology coordinator. An old
        // history operation under the same key keeps its own path below, in the mode it was stored with.
        if (armOn) {
          const idempotencyKey = c.req.header('idempotency-key');
          if (!idempotencyKey) {
            return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
          }
          if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
            return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
          }
          if (!isValidObjectId(page_id)) return c.json(PAGE_NOT_FOUND_BODY, 404);
          try {
            const command = include_descendants ? ('subtree-rename' as const) : ('rename' as const);
            const historyFingerprint = createHash('sha256')
              .update(JSON.stringify({ page_id: String(page_id), new_path: newPagePath, create_redirect: Boolean(create_redirect) }))
              .digest('hex');
            const fingerprint = hierarchyRequestFingerprint({
              command,
              page_id: String(page_id),
              new_path: newPagePath,
              include_descendants: Boolean(include_descendants),
              create_redirect: Boolean(create_redirect),
              strategy: body.strategy,
              ...executeConfirmationOf(body),
            });
            const owner = await resolveHierarchyOwner({
              history: {
                key: { actor: user._id, command: include_descendants ? 'subtree_rename' : 'rename', idempotencyKey },
                fingerprint: historyFingerprint,
              },
              command,
              actorId: user._id,
              idempotencyKey,
              fingerprint,
            });
            if (owner === 'identity-conflict') return c.json(hierarchyConflictBody('OPERATION_IDENTITY_CONFLICT'), 409);
            if (owner === 'hierarchy') {
              const existing = await readAuthorizationOperationByIdentity(crowi, {
                actorKey: user._id.toHexString(),
                command: HIERARCHY_OPERATION_COMMANDS[command],
                idempotencyKey,
              });
              // The root's revision precondition is the existing one, judged for a new request only.
              if (!existing && revision_id) {
                const current = await readCurrentForAnswer(String(page_id), user);
                if (current && !current.isUpdatable(revision_id)) return c.json(pageRevisionConflictBody(), 409);
              }
              const outcome = await runHierarchy({
                command,
                actor: user,
                idempotencyKey,
                fingerprint,
                source: toPageHistoryEventSource(c.get('authContext')?.kind),
                pageId: new Types.ObjectId(page_id),
                oldPath: null,
                newPath: newPagePath,
                includeDescendants: Boolean(include_descendants),
                createRedirect: Boolean(create_redirect),
                strategy: body.strategy ?? null,
                ...executeConfirmationOf(body),
              });
              if (outcome.kind === 'completed') {
                const page = await completedPageResponse(c, String(page_id), user, outcome.replay);
                if (!page) return c.json(PAGE_NOT_FOUND_BODY, 404);
                const renamedCount = include_descendants ? await movedCountOf(outcome.operationId) : 1;
                return c.json({ page, renamed_count: renamedCount }, 200);
              }
              return sendHierarchyAnswer(c, answerOutcome(outcome)) as never;
            }
          } catch (err) {
            debug('Error renaming page under the arm: %s', (err as Error).name);
            return c.json(INTERNAL_ERROR_BODY, 500);
          }
        }

        const subtreeFingerprint = include_descendants
          ? createHash('sha256')
              .update(JSON.stringify({ page_id: String(page_id), new_path: newPagePath, create_redirect: Boolean(create_redirect) }))
              .digest('hex')
          : undefined;
        if (include_descendants) {
          const rootResolution = await resolvePageHistoryOperation(
            crowi,
            { actor: user._id, command: 'subtree_rename', idempotencyKey: subtreeIdempotencyKey! },
            subtreeFingerprint!,
          );
          if (rootResolution.kind === 'fingerprint-mismatch') {
            return c.json(
              { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
              409,
            );
          }
          if (rootResolution.kind !== 'miss') {
            // Re-entry must bypass the granted-page helper's transitional-
            // hiding — a root-only crash still needs the raw document to
            // create its first member, and the command can resume even if
            // the page vanished (findPageByIdForReentry returns null rather
            // than throwing for that case). What it must NOT bypass is grant
            // / draft: a caller who lost access since the first delivery
            // gets 404, not this page's body. Both re-loads below (the root
            // going in, and the one after execution finds no page in
            // `successes`) go through the same read for that reason.
            try {
              const replayRootPage = (await Page.findPageByIdForReentry(page_id, user)) as PageDocument | null;
              const result = await executeSubtreeRename(crowi, Page, null, user, {
                page: replayRootPage,
                pageId: new Types.ObjectId(page_id),
                toPath: newPagePath,
                actor: user._id,
                user,
                source: toPageHistoryEventSource(c.get('authContext')?.kind),
                idempotencyKey: subtreeIdempotencyKey!,
                requestFingerprint: subtreeFingerprint!,
                createRedirectPage: Boolean(create_redirect),
              });
              if (!result.ok) {
                if (result.kind === 'fingerprint-mismatch') {
                  return c.json(
                    { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
                    409,
                  );
                }
                if (result.kind === 'validation') {
                  return c.json(renameTreeFailedBody('Some pages cannot be moved to the destination path.', result.conflicts), 400);
                }
                debug('Error renaming subtree:', result.message);
                return c.json(
                  renameTreeFailedBody(`Failed to move the whole subtree — some pages may already have been moved. (${result.message})`, [], true),
                  400,
                );
              }
              const { outcome } = result;
              const movedRoot =
                outcome.successes.find((page) => page._id.equals(page_id)) ?? ((await Page.findPageByIdForReentry(page_id, user)) as PageDocument | null);
              if (!movedRoot) return c.json(PAGE_NOT_FOUND_BODY, 404);
              const populated = await populateAndEnrich(movedRoot, user);
              c.header('Idempotency-Replayed', 'true');
              return c.json({ page: pageToResponse(populated), renamed_count: outcome.successes.length }, 200);
            } catch (err) {
              const error = err as Error;
              if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
                return c.json(PAGE_NOT_FOUND_BODY, 404);
              }
              throw err;
            }
          }
        }

        try {
          const pageData = (await Page.findPageByIdForReentry(page_id, user)) as PageDocument | null;
          if (!pageData) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          // Shared by both the subtree and single-page branches below — the
          // subtree branch's own "someone else is mid-move" check needs it
          // before the single-page section (where the trash/restore handlers'
          // equivalent constant is declared) even exists.
          const renameInProgressBody = { error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } };

          // A trashed page is restored first, never renamed out of the trash.
          if (pageData.isDeleted()) return c.json(PAGE_NOT_FOUND_BODY, 404);

          // The user home page (`/user/<username>`) is bound to the username
          // and must not be renamed (mirrors `isDeletableName`). Checked on
          // the source path so it blocks both the single-page and
          // include_descendants forms.
          if (!Page.isRenamableName(pageData.path)) {
            return c.json(pageBadRequestBody('PAGE_INVALID_NAME', `This page cannot be renamed (${pageData.path})`), 400);
          }

          // Optimistic-lock on the root page's revision — same as the
          // single-page path. Sub-pages are not individually version-checked
          // (legacy renameTree parity).
          if (revision_id && !pageData.isUpdatable(revision_id)) {
            return c.json(pageRevisionConflictBody(), 409);
          }

          // ------------------------------------------------------------
          // Subtree move — root + grant-visible descendants.
          // ------------------------------------------------------------
          if (include_descendants) {
            // `rootResolution.kind === 'miss'` was already established above
            // (the `!== 'miss'` branch returns before reaching here), so this
            // is a normal, non-re-entry request — a transitional root means
            // some OTHER operation is mid-move on it.
            if (isTransitionalPageStatus(pageData.status)) {
              return c.json(renameInProgressBody, 409);
            }
            if (!(await mayManage(pageData, user))) return c.json(PAGE_NOT_FOUND_BODY, 404);
            if (refusesNonPublicTopPage(newPagePath, pageData.grant)) return c.json(TOP_PAGE_GRANT_PUBLIC_ONLY_BODY, 400);
            const oldStripped = pageData.path.replace(/\/+$/, '');
            const descendantRoot = pageData.path.endsWith('/') ? pageData.path : `${pageData.path}/`;
            const selfPaths = new Set([pageData.path, oldStripped]);
            const subtree = (await Page.findListByStartWith(descendantRoot, user, { limit: 0 })) as PageDocument[];
            const descendants = subtree.filter((page) => !selfPaths.has(page.path));
            const unmanaged = await firstUnmanaged(descendants, user);
            if (unmanaged)
              return c.json(renameTreeFailedBody('Some pages cannot be moved by you.', [{ path: unmanaged.path, reasons: ['PAGE_NOT_GRANTED'] }]), 400);
            const newBase = newPagePath.replace(/\/+$/, '');
            const pathMap = Page.getPathMap([{ path: pageData.path }, ...descendants.map((page) => ({ path: page.path }))], pageData.path, newBase) as Record<
              string,
              string
            >;
            if (newPageIsPortal) pathMap[pageData.path] = newPagePath;

            const result = await executeSubtreeRename(crowi, Page, pathMap, user, {
              page: pageData,
              pageId: pageData._id,
              memberPages: [pageData, ...descendants],
              fromPath: pageData.path,
              toPath: newPagePath,
              actor: user._id,
              user,
              source: toPageHistoryEventSource(c.get('authContext')?.kind),
              idempotencyKey: subtreeIdempotencyKey!,
              requestFingerprint: subtreeFingerprint!,
              createRedirectPage: Boolean(create_redirect),
            });
            if (!result.ok) {
              if (result.kind === 'fingerprint-mismatch') {
                return c.json(
                  { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
                  409,
                );
              }
              if (result.kind === 'validation') {
                return c.json(renameTreeFailedBody('Some pages cannot be moved to the destination path.', result.conflicts), 400);
              }
              debug('Error renaming subtree:', result.message);
              return c.json(
                renameTreeFailedBody(`Failed to move the whole subtree — some pages may already have been moved. (${result.message})`, [], true),
                400,
              );
            }

            const { outcome } = result;
            // eslint-disable-next-line no-restricted-syntax -- re-read of the page this request already authorized via findPageByIdForReentry
            const movedRoot = outcome.successes.find((page) => page._id.equals(pageData._id)) ?? ((await Page.findById(pageData._id)) as PageDocument | null);
            if (!movedRoot) return c.json(PAGE_NOT_FOUND_BODY, 404);
            const populated = await populateAndEnrich(movedRoot, user);
            if (outcome.replayed) c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populated), renamed_count: outcome.successes.length }, 200);
          }

          // ------------------------------------------------------------
          // Single-page rename (default / back-compat).
          // ------------------------------------------------------------
          // Honour `create_redirect` regardless of the destination's
          // portal-ness. Portalizing `/x` → `/x/` leaves a redirect at the
          // old content path so existing links / bookmarks to `/x` keep
          // resolving (to the new portal) — the same behaviour every other
          // rename already has (RenameDialog always requests a redirect). The
          // redirect stub has `redirectTo` set, so `findExistingTwin` (which
          // filters `redirectTo: null`) does not treat it as a `/x` ↔ `/x/`
          // twin, and it is hidden from listings (also `redirectTo: null`).
          // RFC-0021 Phase 2c-2a — the single-page rename runs as a recorded
          // operation from here on.
          const idempotencyKey = c.req.header('idempotency-key');
          if (!idempotencyKey) {
            return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
          }
          if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
            return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
          }

          const source = toPageHistoryEventSource(c.get('authContext')?.kind);
          const fingerprint = createHash('sha256')
            .update(JSON.stringify({ page_id: String(pageData._id), new_path: newPagePath, create_redirect: Boolean(create_redirect) }))
            .digest('hex');
          const operationKey = { actor: user._id, command: 'rename' as const, idempotencyKey };
          const renameIncompleteBody = {
            error: {
              code: 'PAGE_TRANSITION_INCOMPLETE' as const,
              message: 'The page was moved but the rename did not finish. Ask an administrator to run the page-history repair.',
            },
          };

          const replay = async (operation: { result?: { status: string; code?: string; message?: string } | null }) => {
            // A settled operation answers from the page as it is now — the
            // original response body is not stored, so there is nothing else
            // truthful to return.
            if (operation.result?.status === 'failed') {
              const code = operation.result.code ?? 'PAGE_TRANSITION_INCOMPLETE';
              return c.json({ error: { code, message: operation.result.message ?? 'The rename did not complete.' } } as never, 400);
            }
            // eslint-disable-next-line no-restricted-syntax -- re-read of the page this request already authorized via findPageByIdForReentry
            const current = (await Page.findById(pageData._id)) as PageDocument | null;
            if (!current) return c.json(PAGE_NOT_FOUND_BODY, 404);
            if (isTransitionalPageStatus(current.status)) {
              return c.json({ error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } }, 409);
            }
            const populatedReplay = await populateAndEnrich(current, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedReplay), renamed_count: 1 }, 200);
          };

          // A record with no result yet: this delivery's own earlier attempt
          // may simply still be running, or it may have crashed between
          // `enterTransition` and `exitTransition`. Either way, re-running the
          // command is safe — it is the same idempotent input the record
          // stored, keyed on the SAME operationId, so `runPageTransition`
          // resumes rather than re-entering. Rebuilt from the RECORD, not
          // `pageData`: by now the page may already be sitting at `toPath`,
          // so re-deriving `fromPath`/`toPath` off it would describe a second
          // move out of the destination it is already at.
          const resumeRename = async (operation: PageHistoryOperationDocument) => {
            if (operation.page == null || operation.fromPath == null || operation.toPath == null) {
              return c.json(renameInProgressBody, 409);
            }
            // eslint-disable-next-line no-restricted-syntax -- the operation record is keyed on the actor and the authorized page_id, so this is the page already authorized
            const resumedPage = (await Page.findById(operation.page)) as PageDocument | null;
            if (!resumedPage) {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            const resumedOutcome = await renamePageCommand(crowi, {
              page: resumedPage,
              fromPath: operation.fromPath,
              toPath: operation.toPath,
              fromStatus: operation.fromStatus ?? null,
              fromStatusPresent: operation.fromStatusPresent === true,
              operationId: operation.operationId,
              actor: user._id,
              user,
              source: operation.source ?? source,
              createRedirectPage: operation.createRedirect === true,
            });
            if (resumedOutcome.status === 'owned-elsewhere' || resumedOutcome.status === 'contended') {
              return c.json(renameInProgressBody, 409);
            }
            if (resumedOutcome.status === 'page-missing') {
              await completeOperation(crowi, operation.operationId, { status: 'moot' });
              return c.json(PAGE_NOT_FOUND_BODY, 404);
            }
            if (resumedOutcome.status === 'incomplete') return c.json(renameIncompleteBody, 400);
            if (await hasOperationCompletionEvidence(crowi, operation)) {
              await completeOperation(crowi, operation.operationId, { status: 'succeeded' });
            }
            const populatedResumed = await populateAndEnrich(resumedOutcome.page, user);
            c.header('Idempotency-Replayed', 'true');
            return c.json({ page: pageToResponse(populatedResumed), renamed_count: 1 }, 200);
          };

          const resolution = await resolvePageHistoryOperation(crowi, operationKey, fingerprint);
          if (resolution.kind === 'fingerprint-mismatch') {
            return c.json(
              { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
              409,
            );
          }
          if (resolution.kind === 'settled') return replay(resolution.operation);
          if (resolution.kind === 'in-flight') return resumeRename(resolution.operation);

          // The re-entry / re-check above only ran for a MATCHING key. A
          // `miss` here can still find the page transitional under a
          // DIFFERENT operation (no record for THIS key exists yet, so it is
          // not a re-entry) — that is genuinely someone else's move in
          // progress, not this caller's to resume.
          if (isTransitionalPageStatus(pageData.status)) {
            return c.json(renameInProgressBody, 409);
          }
          if (!(await mayManage(pageData, user))) return c.json(PAGE_NOT_FOUND_BODY, 404);
          if (refusesNonPublicTopPage(newPagePath, pageData.grant)) return c.json(TOP_PAGE_GRANT_PUBLIC_ONLY_BODY, 400);

          // Only a first delivery validates the destination. A replay must not:
          // by then the page is already sitting at that destination, so the
          // collision check would see the page itself and answer PAGE_EXISTS to
          // a request that in fact succeeded. Core's flow resolves before it
          // validates for exactly this reason.
          //
          // §6 — block the `/x` ↔ `/x/` double-state: refuse to move onto a
          // path whose trailing-slash twin already exists as a real page. The
          // source page itself is excluded, so portalizing `/x` → `/x/` (where
          // the twin IS the page being moved) is allowed.
          // eslint-disable-next-line no-restricted-syntax -- trailing-slash twin occupancy check; only the twin's path reaches the response
          const twinAtNewPath = await Page.findExistingTwin(newPagePath, { excludeId: pageData._id });
          if (twinAtNewPath) {
            return c.json(pageTwinExistsBody(twinAtNewPath.path), 400);
          }

          // Collision at the destination path — unlink an existing
          // redirect when the caller has permission, otherwise refuse.
          // eslint-disable-next-line no-restricted-syntax -- rename-target collision check; it reveals only that the path is occupied, as create does
          const existingAtNewPath = await Page.findOne({ path: newPagePath });
          if (existingAtNewPath) {
            if (existingAtNewPath.isUnlinkable(user)) {
              try {
                await existingAtNewPath.unlink(user);
              } catch (err) {
                const error = err as Error;
                return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', error.message || 'Failed to unlink redirect page at destination'), 400);
              }
            } else {
              return c.json(pageBadRequestBody('PAGE_EXISTS', `Cannot rename to this page name (${newPagePath}). Page exists.`), 400);
            }
          }

          const operationId = randomUUID();
          const created = await createPageHistoryOperation(crowi, {
            ...operationKey,
            operationId,
            requestFingerprint: fingerprint,
            page: pageData._id,
            fromPath: pageData.path,
            toPath: newPagePath,
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            toStatus: pageData.status ?? null,
            createRedirect: Boolean(create_redirect),
            source,
          });
          if (created.kind === 'lost') {
            if (created.resolution.kind === 'fingerprint-mismatch') {
              return c.json(
                { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
                409,
              );
            }
            if (created.resolution.kind === 'settled') return replay(created.resolution.operation);
            return c.json({ error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } }, 409);
          }

          const outcome = await renamePageCommand(crowi, {
            page: pageData,
            fromPath: pageData.path,
            toPath: newPagePath,
            fromStatus: pageData.status ?? null,
            fromStatusPresent: pageData.status != null,
            operationId,
            actor: user._id,
            user,
            source,
            createRedirectPage: Boolean(create_redirect),
          });

          if (outcome.status === 'owned-elsewhere' || outcome.status === 'contended') {
            // The page is mid-move for someone else. Leave our record open: it
            // is still a request nobody answered, and repair can classify it.
            return c.json({ error: { code: 'PAGE_TRANSITION_IN_PROGRESS' as const, message: 'This page is being moved by another operation.' } }, 409);
          }
          if (outcome.status === 'page-missing') {
            await completeOperation(crowi, operationId, { status: 'moot' });
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          if (outcome.status === 'incomplete') return c.json(renameIncompleteBody, 400);

          if (await hasOperationCompletionEvidence(crowi, created.operation)) {
            await completeOperation(crowi, operationId, { status: 'succeeded' });
          }
          const populated = await populateAndEnrich(outcome.page, user);
          return c.json({ page: pageToResponse(populated), renamed_count: 1 }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error renaming page:', error.message);

          if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', error.message || 'Failed to rename page'), 400);
        }
      })

      // --------------------------------------------------------------
      // POST /pages/rename-subtree — move a whole subtree by PATH.
      //
      // For a portal-less folder (a path like '/foo/bar/' that has
      // descendants but no page document of its own, so there is no
      // page_id / revision to key on). Always a subtree move: every
      // grant-visible page under `old_path` is rewritten under `new_path`.
      // --------------------------------------------------------------
      .openapi(renameSubtreeRoute, async (c) => {
        const user = c.get('user');
        const body = c.req.valid('json');
        const { old_path, new_path, create_redirect } = body;

        debug('renameSubtree called with:', { old_path, new_path, create_redirect, userId: user._id });

        const idempotencyKey = c.req.header('idempotency-key');
        if (!idempotencyKey) {
          return c.json({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' as const, message: 'This request requires an Idempotency-Key header.' } }, 400);
        }
        if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
          return c.json(pageBadRequestBody('PAGE_RENAME_FAILED', 'Idempotency-Key must be 16-128 URL-safe characters.'), 400);
        }

        const newPagePath = Page.normalizePath(new_path);
        const oldBase = old_path.replace(/\/+$/, '');
        const newBase = newPagePath.replace(/\/+$/, '');

        // Refuse a destination that normalises to the root portal — every
        // descendant would be rewritten with an empty base.
        if (newBase === '' || !Page.isCreatableName(newBase)) {
          return c.json(pageBadRequestBody('PAGE_INVALID_NAME', `Cannot move the subtree to this path (${newPagePath})`), 400);
        }

        const requestFingerprint = createHash('sha256')
          .update(JSON.stringify({ old_path: oldBase, new_path: newBase, create_redirect: Boolean(create_redirect) }))
          .digest('hex');

        const armOn = readMarkerArm();

        if (armOn === null) return c.json(INTERNAL_ERROR_BODY, 500);
        if (armOn) {
          try {
            const fingerprint = hierarchyRequestFingerprint({
              command: 'subtree-rename',
              old_path: oldBase,
              new_path: newBase,
              create_redirect: Boolean(create_redirect),
              strategy: body.strategy,
              ...executeConfirmationOf(body),
            });
            const owner = await resolveHierarchyOwner({
              history: { key: { actor: user._id, command: 'subtree_rename', idempotencyKey }, fingerprint: requestFingerprint },
              command: 'subtree-rename',
              actorId: user._id,
              idempotencyKey,
              fingerprint,
            });
            if (owner === 'identity-conflict') return c.json(hierarchyConflictBody('OPERATION_IDENTITY_CONFLICT'), 409);
            if (owner === 'hierarchy') {
              const outcome = await runHierarchy({
                command: 'subtree-rename',
                actor: user,
                idempotencyKey,
                fingerprint,
                source: toPageHistoryEventSource(c.get('authContext')?.kind),
                pageId: null,
                oldPath: oldBase,
                newPath: newBase,
                includeDescendants: true,
                createRedirect: Boolean(create_redirect),
                strategy: body.strategy ?? null,
                ...executeConfirmationOf(body),
              });
              if (outcome.kind === 'completed') {
                if (outcome.replay) c.header('Idempotency-Replayed', 'true');
                return c.json({ renamed_count: await movedCountOf(outcome.operationId) }, 200);
              }
              return sendHierarchyAnswer(c, answerOutcome(outcome)) as never;
            }
          } catch (err) {
            debug('Error moving a subtree under the arm: %s', (err as Error).name);
            return c.json(INTERNAL_ERROR_BODY, 500);
          }
        }

        const rootResolution = await resolvePageHistoryOperation(crowi, { actor: user._id, command: 'subtree_rename', idempotencyKey }, requestFingerprint);
        if (rootResolution.kind === 'fingerprint-mismatch') {
          return c.json(
            { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
            409,
          );
        }
        if (rootResolution.kind !== 'miss') {
          const result = await executeSubtreeRename(crowi, Page, null, user, {
            page: null,
            pageId: null,
            fromPath: oldBase,
            toPath: newBase,
            actor: user._id,
            user,
            source: toPageHistoryEventSource(c.get('authContext')?.kind),
            idempotencyKey,
            requestFingerprint,
            createRedirectPage: Boolean(create_redirect),
          });
          if (!result.ok) {
            if (result.kind === 'fingerprint-mismatch') {
              return c.json(
                { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
                409,
              );
            }
            if (result.kind === 'validation') {
              return c.json(renameTreeFailedBody('Some pages cannot be moved to the destination path.', result.conflicts), 400);
            }
            debug('Error renaming subtree by path:', result.message);
            return c.json(
              renameTreeFailedBody(`Failed to move the whole subtree — some pages may already have been moved. (${result.message})`, [], true),
              400,
            );
          }
          c.header('Idempotency-Replayed', 'true');
          return c.json({ renamed_count: result.outcome.successes.length }, 200);
        }

        try {
          // Grant-filtered subtree under the folder. Drop the folder path
          // itself and its un-slashed twin (a separate page, not a child) —
          // mirrors the client preview (rename-dialog.tsx).
          const descendantRoot = old_path.endsWith('/') ? old_path : `${old_path}/`;
          const selfPaths = new Set([descendantRoot, oldBase]);
          const subtree = await Page.findListByStartWith(descendantRoot, user, { limit: 0 });
          const descendants = subtree.filter((p) => !selfPaths.has(p.path));

          if (descendants.length === 0) {
            return c.json(renameTreeFailedBody('There are no pages to move under this path.', []), 400);
          }

          // Folder rename moves every descendant. A subtree rooted at
          // `/user/` (or `/`) sweeps in every user's home page
          // (`/user/<name>`), which would bypass the single-page rename
          // guard. Refuse the whole move if any source is a home page.
          const unmanagedSource = await firstUnmanaged(descendants, user);
          if (unmanagedSource) {
            return c.json(renameTreeFailedBody('Some pages cannot be moved by you.', [{ path: unmanagedSource.path, reasons: ['PAGE_NOT_GRANTED'] }]), 400);
          }
          const protectedSource = descendants.find((p) => !Page.isRenamableName(p.path));
          if (protectedSource) {
            return c.json(
              renameTreeFailedBody(`This subtree contains a page that cannot be renamed (${protectedSource.path}).`, [
                { path: protectedSource.path, reasons: ['PAGE_INVALID_NAME'] },
              ]),
              400,
            );
          }

          const pathMap = Page.getPathMap(
            descendants.map((p) => ({ path: p.path })),
            oldBase,
            newBase,
          ) as Record<string, string>;
          const result = await executeSubtreeRename(crowi, Page, pathMap, user, {
            page: null,
            pageId: null,
            memberPages: descendants,
            fromPath: oldBase,
            toPath: newBase,
            actor: user._id,
            user,
            source: toPageHistoryEventSource(c.get('authContext')?.kind),
            idempotencyKey,
            requestFingerprint,
            createRedirectPage: Boolean(create_redirect),
          });
          if (!result.ok) {
            if (result.kind === 'fingerprint-mismatch') {
              return c.json(
                { error: { code: 'IDEMPOTENCY_KEY_CONFLICT' as const, message: 'This Idempotency-Key was already used for a different request.' } },
                409,
              );
            }
            if (result.kind === 'validation') {
              return c.json(renameTreeFailedBody('Some pages cannot be moved to the destination path.', result.conflicts), 400);
            }
            debug('Error renaming subtree by path:', result.message);
            return c.json(
              renameTreeFailedBody(`Failed to move the whole subtree — some pages may already have been moved. (${result.message})`, [], true),
              400,
            );
          }

          if (result.outcome.replayed) c.header('Idempotency-Replayed', 'true');
          return c.json({ renamed_count: result.outcome.successes.length }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error renaming subtree by path:', error.message);
          return c.json(renameTreeFailedBody(error.message || 'Failed to move the subtree.', []), 400);
        }
      })
  );
};
