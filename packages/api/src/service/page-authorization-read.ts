import { mongo, type QueryFilter, type Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelError } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';
import type { PageDocument } from 'src/models/page';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { buildReadEvidenceClause, type DecisionPageEvidence } from 'src/models/page-read-evidence';
import { visiblePageGrantOr } from 'src/models/page-visibility';
import { createLogger, type LogData } from 'src/util/logger';
import { compareQueryAuthorization, isComparing } from './page-access/cutover-compare';
import {
  AuthorizationUnavailableError,
  buildModelReadPredicate,
  collectModelAuthorizationSets,
  decideByModel,
  describeModelHandle,
  describeModelPage,
  loadRawPageVersionEvidence,
  modelHandleRestsOnEvidence,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
  resolveModelAccessContext,
} from './page-authorization-evaluator';
import {
  type AuthorizationPageSnapshot,
  AuthorizationUnstableError,
  buildLifecycleClause,
  type AuthorizePageReadOptions,
  type Decision,
  getPageAuthorizationService,
  type PageDecisionOptions,
  type ReadViewerOptions,
} from './page-authorization';

// The logger is created per call, not at import: this module is pulled in by request handlers during boot, so a
// test that replaces `createLogger` after boot must still be the one that receives the warning.
const log = { warn: (message: string, data?: LogData) => createLogger('crowi:authorization:read').warn(message, data) };

/** Everything an authorization fragment (chunks, transition and lifecycle clauses) may add to a query, in BSON bytes. */
export const MAX_AUTHORIZATION_QUERY_BSON_BYTES = 8 * 1024 * 1024;

/** The authorization fragment of a query grew past its byte budget. Nothing was truncated and nothing was sent. */
export class AuthorizationQueryTooLargeError extends AuthorizationModelError {
  constructor() {
    super('query-too-large', 'authorization query fragment exceeds its size budget');
  }
}

export function measureAuthorizationFragmentBytes(fragment: object): number {
  return mongo.BSON.calculateObjectSize(fragment as mongo.Document);
}

/**
 * Refuse a fragment over budget instead of cutting clauses off: a truncated authorization clause would
 * silently widen or narrow what a query returns. The complete command a consumer sends is measured by
 * that consumer; this covers the authorization fragment it composes from.
 */
export function assertAuthorizationFragmentWithinBudget(fragment: object): void {
  if (measureAuthorizationFragmentBytes(fragment) > MAX_AUTHORIZATION_QUERY_BSON_BYTES) throw new AuthorizationQueryTooLargeError();
}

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

const MATCH_NOTHING = { _id: { $in: [] } } as unknown as QueryFilter<PageDocument>;

/**
 * The read-level entry flag: a decision reached through one of the adapters below at level `read` applies the
 * read-evidence conditions. Every other level keeps the decision it had.
 */
const readEntryFor = (level: PagePermissionLevel): { readEntry?: true } => (level === 'read' ? { readEntry: true } : {});

/**
 * The legacy list/count filter: real Pages only (no redirect stub), no Page in an authorization transition,
 * readable under the legacy grant rule, inside the lifecycle whitelist — always one `$and`, in this order. A
 * read-level viewer ends it with the read-evidence clause.
 */
function legacyReadFilter(
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  lifecycle: 'live' | 'any',
  opts: { readEntry?: true } = {},
): QueryFilter<PageDocument> {
  if (level === 'none') return MATCH_NOTHING;
  const clauses: Record<string, unknown>[] = [
    { redirectTo: null },
    { accessPolicyTransition: null },
    { $or: visiblePageGrantOr(actorId) },
    buildLifecycleClause(actorId, lifecycle),
  ];
  if (opts.readEntry) clauses.push(buildReadEvidenceClause());
  return { $and: clauses } as unknown as QueryFilter<PageDocument>;
}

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
): Promise<Decision> {
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [page._id] });
  if (resolved.kind !== 'ok') return 'deny-hidden';
  const decisionOpts: PageDecisionOptions = { ...opts, ...readEntryFor(level) };
  return service.decide(page, resolved.context, level, decisionOpts);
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
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: pages.map((p) => p._id) });
  if (resolved.kind !== 'ok') {
    const hidden = new Map<string, Decision>();
    for (const page of pages) hidden.set(objectIdHex(page._id), 'deny-hidden');
    return hidden;
  }
  return service.decideMany(pages, resolved.context, level, { lifecycle: opts?.lifecycle ?? 'live', ...readEntryFor(level) });
}

async function modelViewer(
  crowi: Crowi,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  lifecycle: 'live' | 'any',
  opts: { readEntry?: true } = {},
): Promise<PageSearchViewer> {
  const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'query' });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind === 'denied') {
    return {
      viewer: { id: actorId, readFilter: MATCH_NOTHING, authority: 'model' },
      authorization: { allowedPolicyIds: [], allowedClaims: [], modelState: 'ready' },
      authority: 'model',
    };
  }
  const readFilter = buildModelReadPredicate(resolved.handle, level, { lifecycle, ...opts });
  assertAuthorizationFragmentWithinBudget(readFilter);
  const sets = collectModelAuthorizationSets(resolved.handle, level);
  return { viewer: { id: actorId, readFilter, authority: 'model' }, authorization: { ...sets, modelState: 'ready' }, authority: 'model' };
}

/** The viewer a list or count query runs under. Legacy builds it from the legacy grant rule without touching the database. */
export async function readViewer(crowi: Crowi, actorId: Types.ObjectId, level: PagePermissionLevel = 'read', opts?: ReadViewerOptions): Promise<PageViewer> {
  const lifecycle = opts?.lifecycle ?? 'live';
  const entry = readEntryFor(level);
  if (readRequestAuthority(crowi).mode === 'legacy') {
    const viewer: PageViewer = { id: actorId, readFilter: legacyReadFilter(actorId, level, lifecycle, entry), authority: 'legacy' };
    // While the cutover compares, the same request's model filter is measured against this one and only reported.
    if (isComparing(crowi)) {
      await compareQueryAuthorization(crowi, {
        actorId,
        level,
        lifecycle,
        legacy: viewer,
        model: () => modelViewer(crowi, actorId, level, lifecycle, entry).then((resolved) => resolved.viewer),
      });
    }
    return viewer;
  }
  return (await modelViewer(crowi, actorId, level, lifecycle, entry)).viewer;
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
  if (readRequestAuthority(crowi).mode === 'model') return modelViewer(crowi, actorId, level, lifecycle);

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
