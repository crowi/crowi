import type { PageCallerAccess } from '@crowi/api-contract';
import { Document, type QueryFilter, type Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelError } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';
import type { PageDocument } from 'src/models/page';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import {
  type DecisionPageEvidence,
  extractId,
  hasPersistedReferenceShape,
  normalizeDecisionPageEvidence,
  normalizeReadPageEvidence,
} from 'src/models/page-read-evidence';
import {
  assertAuthorizationFragmentWithinBudget,
  AuthorizationQueryTooLargeError,
  buildModelReadFilterFromSets,
  legacyReadFilter,
  MATCH_NOTHING,
  MAX_AUTHORIZATION_QUERY_BSON_BYTES,
  measureAuthorizationFragmentBytes,
  pageListScopeToViewer,
} from 'src/models/page-list-read-filter';
import { createLogger, type LogData } from 'src/util/logger';
import type { PageListLifecycle, PageListReadScope } from './page-list-read-scope';
import { compareQueryAuthorization, isComparing } from './page-access/cutover-compare';
import {
  AuthorizationUnavailableError,
  buildModelReadPredicate,
  collectModelAuthorizationSets,
  collectModelReadFilterInputs,
  decideByModel,
  describeModelHandle,
  describeModelPage,
  describeModelQueryPageAccess,
  loadRawPageVersionEvidence,
  type ModelAccessHandle,
  type ModelPageDescription,
  modelHandleRestsOnEvidence,
  operationEligibility,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
  resolveModelAccessContext,
  revalidateModelQueryHandle,
} from './page-authorization-evaluator';
import { type CallerAccessCredential, projectCallerAccess } from './page-caller-access';
import {
  type AuthorizationPageSnapshot,
  AuthorizationUnstableError,
  type AuthorizePageReadOptions,
  type Decision,
  getPageAuthorizationService,
  modelHandleOfContext,
  type PageDecisionOptions,
  type ReadViewerOptions,
} from './page-authorization';

// The logger is created per call, not at import: this module is pulled in by request handlers during boot, so a
// test that replaces `createLogger` after boot must still be the one that receives the warning.
const log = { warn: (message: string, data?: LogData) => createLogger('crowi:authorization:read').warn(message, data) };

// The budget and its error class live in the shared list-filter leaf; they are re-exported from here for the existing importers.
export { AuthorizationQueryTooLargeError, assertAuthorizationFragmentWithinBudget, MAX_AUTHORIZATION_QUERY_BSON_BYTES, measureAuthorizationFragmentBytes };

/**
 * The viewer a list, count or search runs under: whose filter it is, and which authority built it. `authority` is set
 * by the producers below from the same resolution as `readFilter` and never from a request; a consumer that needs a
 * legacy-only rule (the creator listing's PUBLIC condition) reads it here instead of guessing from a grant.
 */
export type PageViewer = { id: Types.ObjectId; readFilter: QueryFilter<PageDocument>; authority: 'legacy' | 'model' };

export type PageSearchAuthorization = {
  allowedPolicyIds: string[];
  allowedClaims: Array<{ pageId: string; policyId: string }>;
  modelState: 'ready' | 'unavailable';
};

/**
 * The viewer and the authorization sets a search request filters with, plus the authority they were resolved under.
 * While the cutover compares, `shadow` carries the model viewer and sets of the same request for the report-only
 * comparison; it never decides what the request returns.
 */
export type PageSearchViewer = {
  viewer: PageViewer;
  authorization: PageSearchAuthorization;
  authority: 'legacy' | 'model';
  shadow?: { viewer: PageViewer; authorization: PageSearchAuthorization };
};

/**
 * The read-level entry flag: a decision reached through one of the adapters below at level `read` applies the
 * read-evidence conditions. Every other level keeps the decision it had.
 */
const readEntryFor = (level: PagePermissionLevel): { readEntry?: true } => (level === 'read' ? { readEntry: true } : {});

/**
 * Receives the model snapshot (null under legacy authority) that authorized a read, synchronously and only on allow.
 * It lets the same request project the caller's operations from that snapshot instead of resolving a second one.
 */
export type AuthorizedPageReadCapture = (handle: ModelAccessHandle | null) => void;

/**
 * Point read of one Page. Under legacy authority the caller's snapshot decides for itself — a redirect stub
 * included, and its target is never loaded — with no database access at all. Under model authority a redirect
 * stub is revealed only when the stub and its target both authorize. An unresolvable actor or an unstable
 * snapshot is hidden, never allowed.
 */
export async function authorizePageRead(
  crowi: Crowi,
  page: AuthorizationPageSnapshot,
  actorId: Types.ObjectId,
  level: PagePermissionLevel = 'read',
  opts?: AuthorizePageReadOptions,
  onAuthorized?: AuthorizedPageReadCapture,
): Promise<Decision> {
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [page._id] });
  if (resolved.kind !== 'ok') return 'deny-hidden';
  const decisionOpts: PageDecisionOptions = { ...opts, ...readEntryFor(level) };
  const decision = await service.decide(page, resolved.context, level, decisionOpts);
  if (decision === 'allow' && level === 'read') onAuthorized?.(modelHandleOfContext(crowi, resolved.context));
  return decision;
}

export type AuthorizedRevisionPage = { decision: 'allow'; evidence: Readonly<PageVersionEvidence> } | { decision: Exclude<Decision, 'allow'> };

/**
 * Authorize the Page a Revision reader is about to read from, and hand back the very evidence that was
 * authorized. The Page is read once, from the primary, as version evidence; that frozen evidence is what is
 * decided and what the caller passes on to the reachability query, so the Revision returned is the one this
 * snapshot made canonical — a pointer that moved, or an access change that landed, after this read is never
 * substituted. A missing or unreadable Page is hidden.
 */
export async function authorizeRevisionPage(
  crowi: Crowi,
  pageId: Types.ObjectId,
  actorId: Types.ObjectId,
  level: PagePermissionLevel = 'read',
  opts?: AuthorizePageReadOptions,
  onAuthorized?: AuthorizedPageReadCapture,
): Promise<AuthorizedRevisionPage> {
  let loaded: PageVersionEvidence | null;
  try {
    loaded = await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { decision: 'deny-hidden' };
    throw err;
  }
  if (!loaded) return { decision: 'deny-hidden' };
  Object.freeze(loaded.raw);
  const evidence = Object.freeze(loaded);
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [evidence.pageId] });
  if (resolved.kind !== 'ok') return { decision: 'deny-hidden' };
  const decision = await service.decideRevisionPage(evidence, resolved.context, level, { ...opts, ...readEntryFor(level) });
  if (decision === 'allow' && level === 'read') onAuthorized?.(modelHandleOfContext(crowi, resolved.context));
  return decision === 'allow' ? { decision, evidence } : { decision };
}

/**
 * Batch read of real Pages; a redirect stub is hidden in both authorities. The Map keeps each Page's
 * first-occurrence order. `opts.lifecycle` defaults to `live`; re-entry is a point-read concept and is not offered.
 */
export async function authorizePagesRead(
  crowi: Crowi,
  pages: readonly AuthorizationPageSnapshot[],
  actorId: Types.ObjectId,
  level: PagePermissionLevel = 'read',
  opts?: ReadViewerOptions,
): Promise<Map<string, Decision>> {
  const decided = await decidePagesRead(crowi, pages, actorId, level, opts?.lifecycle ?? 'live');
  if (decided.kind === 'ok') return decided.decisions;
  return hideAll(pages);
}

const hideAll = (pages: readonly AuthorizationPageSnapshot[]): Map<string, Decision> => {
  const hidden = new Map<string, Decision>();
  for (const page of pages) hidden.set(objectIdHex(page._id), 'deny-hidden');
  return hidden;
};

type PagesReadDecided = { kind: 'ok'; decisions: Map<string, Decision> } | { kind: 'denied' } | { kind: 'unstable' };

/** The one resolve-then-decide both batch reads share; it never throws for a denied or unstable resolution, the callers choose. */
async function decidePagesRead(
  crowi: Crowi,
  pages: readonly AuthorizationPageSnapshot[],
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  lifecycle: NonNullable<ReadViewerOptions['lifecycle']>,
): Promise<PagesReadDecided> {
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: pages.map((p) => p._id) });
  if (resolved.kind !== 'ok') return { kind: resolved.kind };
  return { kind: 'ok', decisions: await service.decideMany(pages, resolved.context, level, { lifecycle, ...readEntryFor(level) }) };
}

/**
 * Batch read of the Pages a stored list names (a bookmark, say), for one actor, at level `read` and lifecycle `any`
 * (a readable trashed Page stays). A denied resolution hides every Page; an unstable one throws, so the caller fails
 * instead of answering with a list nobody can tell is empty by mistake. Nothing is resolved for no Pages.
 */
export async function authorizeCandidatePagesRead(
  crowi: Crowi,
  pages: readonly AuthorizationPageSnapshot[],
  actorId: Types.ObjectId,
): Promise<Map<string, Decision>> {
  if (pages.length === 0) return new Map();
  const decided = await decidePagesRead(crowi, pages, actorId, 'read', 'any');
  if (decided.kind === 'ok') return decided.decisions;
  if (decided.kind === 'unstable') throw new AuthorizationUnstableError();
  return hideAll(pages);
}

/**
 * The resolved model snapshot a viewer's predicate was built from, keyed by the viewer object itself: the handle is
 * opaque and must not travel inside a value that is serialized or shared across requests. A viewer that was never
 * registered (legacy, shadow, denied) has no model context and projects to null.
 */
const viewerModelContexts = new WeakMap<PageViewer, { handle: ModelAccessHandle; lifecycle: 'live' | 'any' }>();

type ResolvedModelViewer = { search: PageSearchViewer; scope: PageListReadScope | null };
type ResolvedReadViewer = { viewer: PageViewer; scope: PageListReadScope | null };

async function modelViewer(
  crowi: Crowi,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  lifecycle: PageListLifecycle,
  opts: { readEntry?: true } = {},
): Promise<ResolvedModelViewer> {
  const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'query' });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind === 'denied') {
    const authorization: PageSearchAuthorization = { allowedPolicyIds: [], allowedClaims: [], modelState: 'ready' };
    if (opts.readEntry) {
      const scope: PageListReadScope = { kind: 'denied', authority: 'model', actorId: actorId.toHexString(), lifecycle };
      return { search: { viewer: pageListScopeToViewer(scope), authorization, authority: 'model' }, scope };
    }
    return { search: { viewer: { id: actorId, readFilter: MATCH_NOTHING, authority: 'model' }, authorization, authority: 'model' }, scope: null };
  }
  return modelViewerOf(actorId, resolved.handle, level, lifecycle, opts);
}

function modelViewerOf(
  actorId: Types.ObjectId,
  handle: ModelAccessHandle,
  level: PagePermissionLevel,
  lifecycle: PageListLifecycle,
  opts: { readEntry?: true },
): ResolvedModelViewer {
  const { actorId: handleActorId, sets } = collectModelReadFilterInputs(handle, level);
  let viewer: PageViewer;
  let scope: PageListReadScope | null = null;
  if (opts.readEntry) {
    if (!handleActorId.equals(actorId)) throw new Error('the authorization snapshot belongs to another actor');
    scope = {
      kind: 'model',
      authority: 'model',
      actorId: handleActorId.toHexString(),
      lifecycle,
      allowedPolicyIds: [...sets.allowedPolicyIds],
      allowedClaims: sets.allowedClaims.map((claim) => ({ pageId: claim.pageId, policyId: claim.policyId })),
    };
    viewer = pageListScopeToViewer(scope);
  } else {
    viewer = { id: actorId, readFilter: buildModelReadFilterFromSets(handleActorId, sets, { lifecycle, ...opts }), authority: 'model' };
  }
  assertAuthorizationFragmentWithinBudget(viewer.readFilter);
  viewerModelContexts.set(viewer, { handle, lifecycle });
  return { search: { viewer, authorization: { ...sets, modelState: 'ready' }, authority: 'model' }, scope };
}

/**
 * The viewer, and the list scope it was built from, that a read-level list or count runs under. Legacy builds it from
 * the legacy grant rule without touching the database. `sameRequestAs` is a viewer the same request already resolved
 * for the same actor: under model authority the new viewer is built on that viewer's snapshot instead of resolving
 * the actor again. The scope is issued on read-level entry only; every other level yields `null`.
 */
async function resolveReadViewer(
  crowi: Crowi,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  opts?: ReadViewerOptions,
  sameRequestAs?: PageViewer,
): Promise<ResolvedReadViewer> {
  const lifecycle = opts?.lifecycle ?? 'live';
  const entry = readEntryFor(level);
  if (readRequestAuthority(crowi).mode === 'legacy') {
    let scope: PageListReadScope | null = null;
    let viewer: PageViewer;
    if (entry.readEntry) {
      scope = { kind: 'legacy', authority: 'legacy', actorId: actorId.toHexString(), lifecycle };
      viewer = pageListScopeToViewer(scope);
    } else {
      viewer = { id: actorId, readFilter: legacyReadFilter(actorId, level, lifecycle, entry), authority: 'legacy' };
    }
    // While the cutover compares, the same request's model filter is measured against this one and only reported.
    if (isComparing(crowi)) {
      await compareQueryAuthorization(crowi, {
        actorId,
        level,
        lifecycle,
        legacy: viewer,
        model: () => modelViewer(crowi, actorId, level, lifecycle, entry).then((resolved) => resolved.search.viewer),
      });
    }
    return { viewer, scope };
  }
  const base = sameRequestAs?.authority === 'model' && sameRequestAs.id.equals(actorId) ? viewerModelContexts.get(sameRequestAs) : undefined;
  const resolved = base ? modelViewerOf(actorId, base.handle, level, lifecycle, entry) : await modelViewer(crowi, actorId, level, lifecycle, entry);
  return { viewer: resolved.search.viewer, scope: resolved.scope };
}

/** The viewer a list or count query runs under (see `resolveReadViewer`). */
export async function readViewer(
  crowi: Crowi,
  actorId: Types.ObjectId,
  level: PagePermissionLevel = 'read',
  opts?: ReadViewerOptions,
  sameRequestAs?: PageViewer,
): Promise<PageViewer> {
  return (await resolveReadViewer(crowi, actorId, level, opts, sameRequestAs)).viewer;
}

/**
 * The viewer each issued list scope was built with, keyed by the scope object itself: a scope is only trusted when this
 * resolution issued it, and the access projection reads the snapshot back through the same object.
 */
const listScopeViewers = new WeakMap<PageListReadScope, PageViewer>();

/** The viewer an issued list scope was built with, or undefined for a scope no resolution here issued (a copy, a forgery). */
export const getPageListScopeViewer = (scope: PageListReadScope): PageViewer | undefined => listScopeViewers.get(scope);

/**
 * What `actorId` may list at read level, as plain values: the authorization is resolved once, here, and the scope is
 * what a repository filters with. `sameRequestAs` is a scope this request already had issued for the same actor: the new
 * scope (another lifecycle) is derived from that scope's snapshot instead of resolving the actor again, and rejects if the
 * authority it was issued under no longer holds.
 */
export async function readPageListScope(
  crowi: Crowi,
  actorId: Types.ObjectId,
  lifecycle: PageListLifecycle,
  sameRequestAs?: PageListReadScope,
): Promise<PageListReadScope> {
  let base: PageViewer | undefined;
  if (sameRequestAs) {
    base = listScopeViewers.get(sameRequestAs);
    if (!base || sameRequestAs.actorId !== actorId.toHexString()) throw new Error('the list scope to derive from was not issued for this actor');
    if (sameRequestAs.kind === 'denied') {
      const denied: PageListReadScope = { kind: 'denied', authority: sameRequestAs.authority, actorId: sameRequestAs.actorId, lifecycle };
      const viewer = pageListScopeToViewer(denied);
      listScopeViewers.set(denied, viewer);
      return denied;
    }
  }
  const { viewer, scope } = await resolveReadViewer(crowi, actorId, 'read', { lifecycle }, base);
  if (!scope) throw new Error('a read-level resolution issued no list scope');
  if (sameRequestAs && scope.authority !== sameRequestAs.authority) throw new Error('the authority changed while the list scopes of one request were derived');
  listScopeViewers.set(scope, viewer);
  return scope;
}

/**
 * The viewer plus the canonical authorization sets a search backend filters with. Under legacy authority the
 * legacy viewer is authoritative and always returned; the model sets are materialized only as a best effort and
 * degrade to `modelState: 'unavailable'` (never to a wider viewer) when the model state cannot be verified. Under
 * model authority the same failure is a controlled error raised before any query is issued.
 */
export async function readSearchViewer(
  crowi: Crowi,
  actorId: Types.ObjectId,
  level: PagePermissionLevel = 'read',
  opts?: ReadViewerOptions,
): Promise<PageSearchViewer> {
  const lifecycle = opts?.lifecycle ?? 'live';
  if (readRequestAuthority(crowi).mode === 'model') return (await modelViewer(crowi, actorId, level, lifecycle)).search;

  const viewer: PageViewer = { id: actorId, readFilter: legacyReadFilter(actorId, level, lifecycle), authority: 'legacy' };
  const unavailable = { allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' } as PageSearchAuthorization;
  try {
    const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'query' });
    if (resolved.kind !== 'ok') return { viewer, authorization: unavailable, authority: 'legacy' };
    const authorization: PageSearchAuthorization = { ...collectModelAuthorizationSets(resolved.handle, level), modelState: 'ready' };
    if (!isComparing(crowi)) return { viewer, authorization, authority: 'legacy' };
    // The model sets of this same request, for the report-only search comparison.
    const readFilter = buildModelReadPredicate(resolved.handle, level, { lifecycle });
    assertAuthorizationFragmentWithinBudget(readFilter);
    return { viewer, authorization, authority: 'legacy', shadow: { viewer: { id: actorId, readFilter, authority: 'model' }, authorization } };
  } catch (err) {
    if (!(err instanceof AuthorizationModelError)) throw err;
    log.warn('model authorization unavailable; serving the legacy viewer', {
      code: err.code,
      ...(err instanceof AuthorizationUnavailableError ? { policyIds: err.policyIds, codes: err.codes } : {}),
    });
    return { viewer, authorization: unavailable, authority: 'legacy' };
  }
}

export type PageAccessViewAuthorization =
  | { kind: 'denied'; decision: 'deny-hidden' | 'deny-forbidden' | 'pending' }
  | {
      kind: 'allowed';
      /** The highest level the actor holds on the Page, decided on the same snapshot as the read. */
      effectiveLevel: PagePermissionLevel;
      canManage: boolean;
      /** The policy head the decision rested on: a DTO built from it never mixes in a head read later. */
      head: PolicySnapshotHead;
      pageEvidence: DecisionPageEvidence;
      actorId: Types.ObjectId;
      actorGeneration: number;
      authorityVersion: number;
    };

const VIEW_LEVELS_ABOVE_READ: readonly PagePermissionLevel[] = ['manage', 'edit', 'comment'];

/**
 * Model authority only: what the actor may see of a Page's access, decided on one request-local snapshot. READ
 * comes first and is required; only then are the higher levels decided on the same snapshot, and the policy head
 * and Page evidence that snapshot captured are handed back so the caller reads bindings from exactly that head.
 * A higher level that is merely forbidden falls through to the next one; anything else hides the Page. The Page
 * must be the persisted row the snapshot captured — a row that moved between the caller's read and the snapshot
 * is hidden rather than decided on either version.
 */
export async function authorizePageAccessView(
  crowi: Crowi,
  page: Readonly<PageVersionEvidence>,
  actorId: Types.ObjectId,
): Promise<PageAccessViewAuthorization> {
  const hidden = { kind: 'denied', decision: 'deny-hidden' } as const;
  if (page.redirectTo !== null) return hidden;
  const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'page', pageIds: [page.pageId] });
  if (resolved.kind !== 'ok') return hidden;
  const { handle } = resolved;
  if (!modelHandleRestsOnEvidence(handle, page.pageId, page)) return hidden;

  const read = decideByModel(page.pageId, handle, 'read', { readEntry: true, lifecycle: 'live', redirect: 'pair' });
  if (read !== 'allow') return { kind: 'denied', decision: read };

  let effectiveLevel: PagePermissionLevel = 'read';
  let canManage = false;
  for (const level of VIEW_LEVELS_ABOVE_READ) {
    const decision = decideByModel(page.pageId, handle, level, { lifecycle: 'live', redirect: 'pair' });
    if (decision === 'deny-forbidden') continue;
    if (decision !== 'allow') return { kind: 'denied', decision };
    effectiveLevel = level;
    canManage = level === 'manage';
    break;
  }

  const description = describeModelPage(handle, page.pageId);
  if (description.kind !== 'ok') return hidden;
  const facts = describeModelHandle(handle);
  return {
    kind: 'allowed',
    effectiveLevel,
    canManage,
    head: description.head,
    pageEvidence: description.pageEvidence,
    actorId: facts.actorId,
    actorGeneration: facts.actorGeneration,
    authorityVersion: facts.authorityVersion,
  };
}

export type PageAccessLevelEvaluation =
  | { kind: 'ok'; effectiveLevel: PagePermissionLevel; canManage: boolean }
  | { kind: 'actor-unavailable' }
  | { kind: 'unstable' }
  | { kind: 'moved' };

/**
 * Model authority only: the level another user holds on a Page the caller already read, evaluated from that user's own
 * current state without impersonating them. Unlike `authorizePageAccessView`, a user who cannot read the Page is a
 * result (`none`), not a refusal. The evaluation is pinned to the caller's snapshot: it is `moved` unless the target's
 * own snapshot rests on the same Page evidence and the same policy head the caller's view captured.
 */
export async function evaluatePageAccessLevel(
  crowi: Crowi,
  view: { head: PolicySnapshotHead; pageEvidence: DecisionPageEvidence },
  targetId: Types.ObjectId,
): Promise<PageAccessLevelEvaluation> {
  const pageId = view.pageEvidence.pageId;
  const resolved = await resolveModelAccessContext(crowi, targetId, { kind: 'page', pageIds: [pageId] });
  if (resolved.kind === 'denied') return { kind: 'actor-unavailable' };
  if (resolved.kind === 'unstable') return { kind: 'unstable' };
  const { handle } = resolved;
  if (!modelHandleRestsOnEvidence(handle, pageId, view.pageEvidence)) return { kind: 'moved' };
  const description = describeModelPage(handle, pageId);
  if (
    description.kind !== 'ok' ||
    !description.head._id.equals(view.head._id) ||
    description.head.headRevision !== view.head.headRevision ||
    description.head.authorizationEpoch !== view.head.authorizationEpoch
  ) {
    return { kind: 'moved' };
  }

  const read = decideByModel(pageId, handle, 'read', { readEntry: true, lifecycle: 'live', redirect: 'pair', deniedRead: 'forbidden' });
  if (read === 'deny-forbidden' || read === 'deny-hidden') return { kind: 'ok', effectiveLevel: 'none', canManage: false };
  if (read !== 'allow') return { kind: 'moved' };

  for (const level of VIEW_LEVELS_ABOVE_READ) {
    const decision = decideByModel(pageId, handle, level, { lifecycle: 'live', redirect: 'pair' });
    if (decision === 'allow') return { kind: 'ok', effectiveLevel: level, canManage: level === 'manage' };
    if (decision !== 'deny-forbidden') return { kind: 'moved' };
  }
  return { kind: 'ok', effectiveLevel: 'read', canManage: false };
}

type PageAccessInput = PageDocument | Readonly<Record<string, unknown>>;
/**
 * A page-scoped model context for callers outside this adapter (the self access overview): the handle to decide with
 * and a description of each page in scope. Materializing the context stays inside the read adapter.
 */
export type ModelPagesView = { kind: 'ready'; handle: ModelAccessHandle; describe: (pageId: Types.ObjectId) => ModelPageDescription } | { kind: 'unavailable' };

export async function readModelPagesView(crowi: Crowi, actorId: Types.ObjectId, pageIds: readonly Types.ObjectId[]): Promise<ModelPagesView> {
  const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'page', pageIds });
  if (resolved.kind !== 'ok') return { kind: 'unavailable' };
  const { handle } = resolved;
  return { kind: 'ready', handle, describe: (pageId) => describeModelPage(handle, pageId) };
}

export type CallerAccessMap = ReadonlyMap<string, PageCallerAccess | null>;

const nullMap = (ids: readonly string[]): Map<string, PageCallerAccess | null> => new Map(ids.map((id) => [id, null]));

/** Records why caller access is null, once per classification code: a fixed sentence, the code and the error class, never a message or a value. */
export type CallerAccessNullReporter = (code: string, err?: unknown) => void;

/** A reporter for one request: every projection the request makes shares it, so each code is recorded once per request. */
export function createCallerAccessNullReporter(): CallerAccessNullReporter {
  const seen = new Set<string>();
  return (code, err) => {
    if (seen.has(code)) return;
    seen.add(code);
    log.warn('caller access could not be evaluated; answering null', { code, ...(err instanceof Error ? { errorName: err.name } : {}) });
  };
}

const idOf = (page: PageAccessInput): string | null => extractId((page as { _id?: unknown })._id)?.toHexString() ?? null;

/**
 * The decision evidence of a Page a caller holds. A hydrated document uses what was captured from the raw row it was
 * built from; a plain row must itself store every reference as a bare id. Anything else is not evidence.
 */
function evidenceOfPage(page: PageAccessInput): DecisionPageEvidence | null {
  const record = page as Record<string, unknown>;
  if (page instanceof Document) return normalizeReadPageEvidence(record);
  return hasPersistedReferenceShape(record) ? normalizeDecisionPageEvidence(record) : null;
}

/** The Page's path, or null when the row does not carry one: a path decides the top-page condition, so it is never guessed. */
const pathOf = (page: PageAccessInput): string | null => {
  const path = (page as { path?: unknown }).path;
  return typeof path === 'string' && path.length > 0 ? path : null;
};

/**
 * The caller's access to the Pages a model viewer's query returned, as a Map of lowercase Page id to its access or
 * null (unknown). It re-reads the viewer's resolved snapshot once and decides every row from the evidence the row was
 * read with, with no further database access. It never rejects: a moved snapshot, a changed authority or a failed
 * re-read nulls every id, and a row that cannot be decided or whose projection throws nulls only itself.
 */
export async function projectViewerCallerAccess(
  crowi: Crowi,
  viewer: PageViewer,
  pages: readonly PageAccessInput[],
  credential: CallerAccessCredential,
  report: CallerAccessNullReporter = createCallerAccessNullReporter(),
): Promise<CallerAccessMap> {
  const ids = pages.map(idOf).filter((id): id is string => id !== null);
  const result = nullMap(ids);
  if (pages.length === 0) return result;
  // A legacy viewer is not evaluated: null is its expected answer, not a failure to report.
  if (viewer.authority !== 'model') return result;

  const context = viewerModelContexts.get(viewer);
  if (!context) {
    report('no-model-context');
    return result;
  }
  try {
    if ((await revalidateModelQueryHandle(crowi, context.handle)) !== 'current') {
      report('snapshot-moved');
      return result;
    }
  } catch (err) {
    report('revalidate-failed', err);
    return result;
  }

  for (const page of pages) {
    const id = idOf(page);
    if (id === null) continue;
    try {
      const evidence = evidenceOfPage(page);
      const path = pathOf(page);
      if (!evidence || path === null) {
        report('evidence-malformed');
        continue;
      }
      const described = describeModelQueryPageAccess(context.handle, evidence, path, context.lifecycle);
      if (described.kind === 'ok')
        result.set(id, projectCallerAccess({ accountLevel: described.accountLevel, credential, eligibility: described.eligibility }));
      else if (described.kind === 'invalid-read') report('invalid-read');
    } catch (err) {
      report('row-failed', err);
    }
  }

  // The authority is the last thing read: one that moved while the rows were decided no longer governs them.
  try {
    const settled = readRequestAuthority(crowi);
    if (settled.mode !== 'model' || settled.version !== describeModelHandle(context.handle).authorityVersion) {
      report('authority-changed');
      return nullMap(ids);
    }
  } catch (err) {
    report('authority-unreadable', err);
    return nullMap(ids);
  }
  return result;
}

/**
 * Re-check that the model snapshot `viewer`'s filter was built from still holds, after every read it filtered. Throws
 * instead of answering when it moved, or when the viewer has no model snapshot (legacy, denied): a response that
 * names paths must not be built from a state that stopped being true while it was read.
 */
export async function assertCurrentModelReadViewer(crowi: Crowi, viewer: PageViewer): Promise<void> {
  const context = viewerModelContexts.get(viewer);
  if (!context) throw new AuthorizationUnstableError();
  let current = false;
  try {
    if ((await revalidateModelQueryHandle(crowi, context.handle)) === 'current') {
      // The authority is the last thing read.
      const settled = readRequestAuthority(crowi);
      current = settled.mode === 'model' && settled.version === describeModelHandle(context.handle).authorityVersion;
    }
  } catch {
    throw new AuthorizationUnstableError();
  }
  if (!current) throw new AuthorizationUnstableError();
}

/**
 * Whether the snapshot that authorized this Page's read may also decide the caller's operations on it: the same actor,
 * a model snapshot of the authority in force now, resting on the very evidence the Page was read with. Anything
 * else is resolved afresh.
 */
function reuseApplies(reuse: ModelAccessHandle, actorId: Types.ObjectId, authorityVersion: number, page: PageDocument): boolean {
  try {
    const facts = describeModelHandle(reuse);
    if (!facts.actorId.equals(actorId) || facts.authorityMode !== 'model' || facts.authorityVersion !== authorityVersion) return false;
    const evidence = evidenceOfPage(page);
    return evidence !== null && modelHandleRestsOnEvidence(reuse, evidence.pageId, evidence);
  } catch {
    return false;
  }
}

const LEVELS_BELOW_MANAGE_DESCENDING: readonly PagePermissionLevel[] = ['manage', 'edit', 'comment'];

/**
 * The caller's access to Pages a point read already returned (a Page, or a revision of one), decided on one
 * page-scoped snapshot pinned to the evidence each Page was read with. A redirect stub is not evaluated, and under
 * legacy authority nothing is: both are null, as is any Page whose snapshot is unstable or no longer matches its
 * evidence. It never rejects.
 */
export async function readCallerAccessForPages(
  crowi: Crowi,
  pages: readonly PageDocument[],
  actorId: Types.ObjectId,
  credential: CallerAccessCredential,
  report: CallerAccessNullReporter = createCallerAccessNullReporter(),
  reuse?: ModelAccessHandle,
): Promise<CallerAccessMap> {
  const ids = pages.map(idOf).filter((id): id is string => id !== null);
  const result = nullMap(ids);
  if (pages.length === 0) return result;

  let authorityVersion: number;
  try {
    const authority = readRequestAuthority(crowi);
    if (authority.mode !== 'model') return result;
    authorityVersion = authority.version;
  } catch (err) {
    report('authority-unreadable', err);
    return result;
  }

  const real = pages.filter((page) => ((page as { redirectTo?: unknown }).redirectTo ?? null) === null);
  if (real.length === 0) return result;

  let handle: ModelAccessHandle;
  const only = real.length === 1 ? real[0] : undefined;
  if (reuse && only && reuseApplies(reuse, actorId, authorityVersion, only)) {
    handle = reuse;
  } else {
    try {
      const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'page', pageIds: real.map((page) => page._id) });
      if (resolved.kind !== 'ok') {
        report(resolved.kind === 'denied' ? 'actor-unavailable' : 'snapshot-unstable');
        return result;
      }
      handle = resolved.handle;
    } catch (err) {
      report('context-failed', err);
      return result;
    }
  }

  for (const page of real) {
    const id = idOf(page);
    if (id === null) continue;
    try {
      const evidence = evidenceOfPage(page);
      if (!evidence || !modelHandleRestsOnEvidence(handle, evidence.pageId, evidence)) {
        report('evidence-mismatch');
        continue;
      }
      if (decideByModel(evidence.pageId, handle, 'read', { readEntry: true, lifecycle: 'any' }) !== 'allow') {
        report('read-not-allowed');
        continue;
      }
      let accountLevel: PagePermissionLevel | null = 'read';
      for (const level of LEVELS_BELOW_MANAGE_DESCENDING) {
        const decision = decideByModel(evidence.pageId, handle, level, { lifecycle: 'any' });
        if (decision === 'allow') {
          accountLevel = level;
          break;
        }
        if (decision !== 'deny-forbidden') {
          accountLevel = null;
          break;
        }
      }
      if (accountLevel === null) {
        report('level-undecidable');
        continue;
      }
      const path = pathOf(page);
      if (path === null) {
        report('evidence-malformed');
        continue;
      }
      result.set(id, projectCallerAccess({ accountLevel, credential, eligibility: operationEligibility(evidence, path, actorId, 'any') }));
    } catch (err) {
      report('row-failed', err);
    }
  }

  try {
    const settled = readRequestAuthority(crowi);
    if (settled.mode !== 'model' || settled.version !== authorityVersion || describeModelHandle(handle).authorityVersion !== authorityVersion) {
      report('authority-changed');
      return nullMap(ids);
    }
  } catch (err) {
    report('authority-unreadable', err);
    return nullMap(ids);
  }
  return result;
}
