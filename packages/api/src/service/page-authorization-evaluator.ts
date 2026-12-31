import { type QueryFilter, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition, RawFieldEvidence } from 'src/models/access-components';
import { AuthorizationModelError, guarded, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import {
  type PageDocument,
  type PageHistoryTransition,
  readRawPageRowForAuthorization,
  readRawPageRowsByAccessTransition,
  readRawPageRowsForAuthorization,
} from 'src/models/page';
import { type CanonicalPageAccessBinding, FOLLOWS_DEFAULT_KEY, objectIdHex as hex, type PrincipalKey, principalKeyOf } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants, readCurrentPolicyGrantsForHeads } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { buildLifecycleClause, buildModelReadFilterFromSets, chunked, isHiddenByLifecycle } from 'src/models/page-list-read-filter';
import { compareLevel, type PagePermissionLevel } from 'src/models/page-permission-level';
import {
  DECISION_PAGE_FIELDS,
  type DecisionPageEvidence,
  extractId,
  hasPersistedReferenceShape,
  isReadEvidenceValid,
  normalizeDecisionPageEvidence,
} from 'src/models/page-read-evidence';
import { isTransitionalPageStatus } from 'src/models/page-visibility';
import { readAllActiveRoles, readEveryoneRole } from 'src/models/role';
import { readImportRoleMemberships } from 'src/models/role-membership';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { readUserAuthorizationState, readUserAuthorizationStatesByIds, type UserAuthorizationSnapshot } from 'src/models/user-authorization-state';
import { type ImportStepContext, readImportStepContext } from 'src/service/import/authority';
import type { ImportPageAccessCoverage, PlannedPageCreation } from 'src/service/import/page-publication';
import { getCutoverSnapshot } from './page-access/cutover-state';
import { composeWithDefault, followsDefaultOwnerOf, isFollowsDefaultHead } from './page-access/default-overlay';
import { evaluateBindingLevel } from './page-access/effective-binding-level';
import { readVerifiedBindings, rememberVerifiedBindings } from './page-access/verified-bindings-cache';
import type { AccessScope, Decision, PageDecisionOptions, ReadLifecycle } from './page-authorization';
import type { PageOperationEligibility } from './page-caller-access';

export { buildLifecycleClause, isHiddenByLifecycle, normalizeDecisionPageEvidence };

/**
 * The model authority's semantics: which Pages an actor may read at a level under the RFC-0026
 * policy model. Everything here reads from the PRIMARY and never trusts a single read: an attempt
 * gathers the actor, Role, claim, policy and Page state, then re-reads every version owner and
 * discards the whole attempt if any of it moved. The facade uses it as the authority once the cutover
 * reached model, and as a report-only shadow while the cutover compares.
 */

const PAGE_SCAN_CHUNK = 2048;
const MAX_ATTEMPTS = 3;

/** The authority a request runs under: model only once the cutover reached model, legacy in every earlier mode. */
export interface RequestAuthority {
  mode: 'legacy' | 'model';
  version: number;
}

const authorities = new WeakMap<object, RequestAuthority>();

/**
 * The authority of this process, from the boot-time cutover snapshot (the test seam overrides it). A snapshot that
 * was never loaded throws; it never reads as legacy. Compare and frozen answer legacy: their shadow model
 * evaluation is a separate, report-only path.
 */
export function readRequestAuthority(crowi: Crowi): RequestAuthority {
  const override = authorities.get(crowi);
  if (override) return override;
  const snapshot = getCutoverSnapshot(crowi);
  return { mode: snapshot.mode === 'model' ? 'model' : 'legacy', version: snapshot.version };
}

/** Test seam: switches a Crowi instance to model authority. Refuses to run outside a test process. */
export function setRequestAuthorityForTests(crowi: Crowi, authority: RequestAuthority | null): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('setRequestAuthorityForTests is only available under test');
  if (authority === null) authorities.delete(crowi);
  else authorities.set(crowi, authority);
}

/** The authority state cannot be trusted to answer (a broken `everyone`, a corrupt policy reachable by the actor). No query is issued. */
export class AuthorizationUnavailableError extends AuthorizationModelError {
  readonly policyIds: readonly string[];
  readonly codes: readonly string[];

  constructor(policyIds: readonly string[], codes: readonly string[]) {
    super('authority-unavailable', 'authorization state is unavailable');
    this.policyIds = policyIds;
    this.codes = codes;
  }
}

/** A Page row whose authorization inputs are unreadable (unknown status, malformed creator, ...). Carries no values. */
export class PageEvidenceMalformedError extends AuthorizationModelError {
  constructor() {
    super('malformed-page-evidence', 'page authorization evidence is malformed');
  }
}

declare const pageVersionEvidenceBrand: unique symbol;

/**
 * Everything a protected write, a collab probe or a Revision-reachability check needs to know about a
 * Page, including the content pointers, the path and the collab epoch, and — per field — whether the
 * property was absent, `null` or a value on disk. Only `loadRawPageVersionEvidence` can construct it.
 */
export type PageVersionEvidence = DecisionPageEvidence & {
  readonly [pageVersionEvidenceBrand]: true;
  revision: Types.ObjectId | null;
  currentRevision: Types.ObjectId | null;
  path: string;
  /** The stable authorization path a pointer/hierarchy operation writes beside the policy pointer; absent and null both read as null. */
  authorizationPath: string | null;
  historyTransition: PageHistoryTransition | null;
  collabLifecycleVersion: number;
  /** The stored kind hint: absent or null is legacy Markdown; any other value than the two kinds is malformed. */
  contentType: 'markdown' | 'artifact' | 'malformed';
  /**
   * Whether the raw row passes what a read-level entry requires of it: every stored reference a bare ObjectId (never
   * a populated-looking object or a string) and the read-evidence conditions. Computed from the same raw row, before
   * normalization could hide either.
   */
  readEntryValid: boolean;
  raw: {
    redirectTo: RawFieldEvidence<string | null>;
    effectiveAccessPolicyId: RawFieldEvidence<Types.ObjectId | null>;
    accessGeneration: RawFieldEvidence<number | null>;
    accessPolicyTransition: RawFieldEvidence<PageAccessTransition | null>;
    revision: RawFieldEvidence<Types.ObjectId | null>;
    currentRevision: RawFieldEvidence<Types.ObjectId | null>;
    path: RawFieldEvidence<string | null>;
    authorizationPath: RawFieldEvidence<string | null>;
    historyTransition: RawFieldEvidence<PageHistoryTransition | null>;
    collabLifecycleVersion: RawFieldEvidence<number | null>;
    status: RawFieldEvidence<DecisionPageEvidence['status']>;
    creator: RawFieldEvidence<Types.ObjectId | null>;
    grant: RawFieldEvidence<DecisionPageEvidence['grant']>;
    grantedUsers: RawFieldEvidence<readonly Types.ObjectId[]>;
  };
};

/**
 * The only constructor of `PageVersionEvidence`: read the Page as BSON from the primary, never through a
 * hydrated document, so absent / `null` / default stay distinguishable. `null` means no such Page; a row
 * whose authorization inputs cannot be understood throws a sanitized `PageEvidenceMalformedError`.
 */
export async function loadRawPageVersionEvidence(crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null> {
  const row = await readRawPageRowForAuthorization(crowi, pageId);
  if (!row) return null;
  return normalizeRawPageVersionEvidence(row as Record<string, unknown>);
}

/** What one Page of a batch read answers: its evidence, no such row, or a row whose evidence cannot be understood. */
export type RawPageEvidenceEntry = { kind: 'evidence'; evidence: PageVersionEvidence } | { kind: 'missing' } | { kind: 'malformed' };

const normalizeEntry = (row: Record<string, unknown>): RawPageEvidenceEntry => {
  try {
    return { kind: 'evidence', evidence: normalizeRawPageVersionEvidence(row) };
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { kind: 'malformed' };
    throw err;
  }
};

/** {@link loadRawPageVersionEvidence} for many Pages in one read, by lowercase hex id. A malformed row fails only itself. */
export async function loadRawPageVersionEvidenceMany(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<ReadonlyMap<string, RawPageEvidenceEntry>> {
  const rows = new Map((await readRawPageRowsForAuthorization(crowi, ids)).map((row) => [String(row._id), row as Record<string, unknown>]));
  return new Map(
    ids.map((id) => {
      const row = rows.get(String(id));
      return [String(id), row ? normalizeEntry(row) : ({ kind: 'missing' } as const)];
    }),
  );
}

/** The `_id`-ordered evidence of one batch of the Pages marked by `operationId`; a malformed row is left out. */
export async function loadRawPageVersionEvidenceByAccessTransition(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; after: Types.ObjectId | null; limit: number },
): Promise<{ pages: { pageId: Types.ObjectId; evidence: PageVersionEvidence }[]; next: Types.ObjectId | null }> {
  const rows = await readRawPageRowsByAccessTransition(crowi, input);
  const pages: { pageId: Types.ObjectId; evidence: PageVersionEvidence }[] = [];
  for (const row of rows) {
    const entry = normalizeEntry(row as Record<string, unknown>);
    if (entry.kind === 'evidence') pages.push({ pageId: row._id as Types.ObjectId, evidence: entry.evidence });
  }
  return { pages, next: rows.length < input.limit ? null : (rows[rows.length - 1]._id as Types.ObjectId) };
}

/** The fields of a raw Page row a committed write's response may echo, copied out of the row the write began from. */
const RESPONSE_PROJECTION_FIELDS = [
  '_id',
  'path',
  'status',
  'redirectTo',
  'creator',
  'grant',
  'grantedUsers',
  'effectiveAccessPolicyId',
  'accessGeneration',
  'accessPolicyTransition',
  'createdAt',
  'updatedAt',
  'lastUpdateUser',
  'commentCount',
  'extended',
  'metadata',
  'revision',
  'currentRevision',
  'contentType',
  'yjsCheckpointAt',
  'collabLifecycleVersion',
] as const;

/** A detached copy: ObjectIds and Dates are fresh instances, arrays and plain objects are copied, nothing aliases the row. */
function detachedCopy(value: unknown): unknown {
  if (value instanceof Types.ObjectId) return new Types.ObjectId(value.toHexString());
  if (value instanceof Date) return new Date(value.getTime());
  if (Array.isArray(value)) return value.map(detachedCopy);
  if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, detachedCopy(inner)]));
  }
  return value;
}

/**
 * One raw Page row read once, as both the version evidence a write is decided and pinned on and a detached
 * projection of the fields its response may echo. Both come from the same BSON row, so a response can never mix
 * the state the write began from with a later read. `pendingHistoryEntry` is carried separately: it gates whether
 * a content save may proceed and is never echoed.
 */
export type RawPageWriteSnapshot = Readonly<{
  evidence: PageVersionEvidence;
  projection: Readonly<Record<string, unknown>>;
  pendingHistoryEntry: unknown;
}>;

export async function loadRawPageWriteSnapshot(crowi: Crowi, pageId: Types.ObjectId): Promise<RawPageWriteSnapshot | null> {
  const row = await readRawPageRowForAuthorization(crowi, pageId);
  if (!row) return null;
  return buildRawPageWriteSnapshot(row as Record<string, unknown>);
}

/**
 * The write snapshot of a Page together with its stored creation receipt, both from one primary read. A creation's
 * publication is pinned to its own receipt and marker, so the two must never come from different states of the row.
 * The receipt is handed over raw: its owner module parses it.
 */
export async function loadRawCreationWriteSnapshot(crowi: Crowi, pageId: Types.ObjectId): Promise<{ snapshot: RawPageWriteSnapshot; receipt: unknown } | null> {
  const row = await readRawPageRowForAuthorization(crowi, pageId);
  if (!row) return null;
  const record = row as Record<string, unknown>;
  return { snapshot: buildRawPageWriteSnapshot(record), receipt: record.creationReceipt };
}

/**
 * The write snapshot of a raw row the caller already read from the primary. A caller that also needs a field the
 * snapshot does not carry (a creation receipt) reads the row once and derives both from it, so the two can never
 * come from different states of the Page.
 */
export function buildRawPageWriteSnapshot(record: Record<string, unknown>): RawPageWriteSnapshot {
  const evidence = normalizeRawPageVersionEvidence(record);
  const projection: Record<string, unknown> = {};
  for (const field of RESPONSE_PROJECTION_FIELDS) {
    if (Object.hasOwn(record, field)) projection[field] = detachedCopy(record[field]);
  }
  return Object.freeze({
    evidence,
    projection: Object.freeze(projection),
    pendingHistoryEntry: Object.hasOwn(record, 'pendingHistoryEntry') ? detachedCopy(record.pendingHistoryEntry) : undefined,
  });
}

function normalizeRawPageVersionEvidence(record: Record<string, unknown>): PageVersionEvidence {
  const decision = normalizeDecisionPageEvidence(record);
  if (!decision) throw new PageEvidenceMalformedError();

  const has = (name: string) => Object.hasOwn(record, name);
  const nullableId = (name: string): Types.ObjectId | null => {
    const value = record[name] ?? null;
    if (value === null) return null;
    const id = extractId(value);
    if (!id) throw new PageEvidenceMalformedError();
    return id;
  };
  const pathValue = record.path;
  if (typeof pathValue !== 'string') throw new PageEvidenceMalformedError();
  const authorizationPathRaw = record.authorizationPath ?? null;
  if (authorizationPathRaw !== null && typeof authorizationPathRaw !== 'string') throw new PageEvidenceMalformedError();
  const epochRaw = record.collabLifecycleVersion ?? 0;
  if (typeof epochRaw !== 'number' || !Number.isInteger(epochRaw) || epochRaw < 0) throw new PageEvidenceMalformedError();
  const historyRaw = record.historyTransition ?? null;
  if (historyRaw !== null && (typeof historyRaw !== 'object' || Array.isArray(historyRaw))) throw new PageEvidenceMalformedError();

  const raw = <T>(name: string, value: T): RawFieldEvidence<T> => (has(name) ? { present: true, value } : { present: false });
  const revision = nullableId('revision');
  const currentRevision = nullableId('currentRevision');
  const contentTypeRaw = record.contentType ?? null;
  const contentType = contentTypeRaw === null || contentTypeRaw === 'markdown' ? 'markdown' : contentTypeRaw === 'artifact' ? 'artifact' : 'malformed';

  return {
    ...decision,
    revision,
    currentRevision,
    path: pathValue,
    authorizationPath: authorizationPathRaw,
    historyTransition: historyRaw as PageHistoryTransition | null,
    collabLifecycleVersion: epochRaw,
    contentType,
    readEntryValid: hasPersistedReferenceShape(record) && isReadEvidenceValid(decision),
    raw: {
      redirectTo: raw('redirectTo', decision.redirectTo),
      effectiveAccessPolicyId: raw('effectiveAccessPolicyId', decision.effectiveAccessPolicyId),
      accessGeneration: raw('accessGeneration', has('accessGeneration') ? (record.accessGeneration === null ? null : decision.accessGeneration) : null),
      accessPolicyTransition: raw('accessPolicyTransition', decision.accessPolicyTransition),
      revision: raw('revision', revision),
      currentRevision: raw('currentRevision', currentRevision),
      path: raw('path', pathValue),
      authorizationPath: raw('authorizationPath', authorizationPathRaw),
      historyTransition: raw('historyTransition', historyRaw as PageHistoryTransition | null),
      collabLifecycleVersion: raw('collabLifecycleVersion', has('collabLifecycleVersion') && record.collabLifecycleVersion === null ? null : epochRaw),
      status: raw('status', decision.status),
      creator: raw('creator', decision.creator),
      grant: raw('grant', decision.grant),
      grantedUsers: raw('grantedUsers', decision.grantedUsers),
    },
  } as unknown as PageVersionEvidence;
}

/** Whether `actorId` is an ACTIVE user, read from the primary. `everyone` and every binding apply to active users only. */
export async function readActiveUserPrimary(crowi: Crowi, actorId: Types.ObjectId): Promise<boolean> {
  return guarded('user', async () => {
    const User = crowi.model('User');
    const row = await User.findOne({ _id: actorId, status: User.STATUS_ACTIVE }).select('_id status').read('primary').lean().exec();
    return row != null;
  });
}

/**
 * `persisted` records whether the row stored every reference as a bare ObjectId: only a read-level entry refuses
 * a row that does not, every other level keeps deciding on the normalized evidence as before.
 */
type PageEntry = { kind: 'ok'; evidence: DecisionPageEvidence; persisted: boolean } | { kind: 'malformed' } | { kind: 'missing' };

type PolicyEntry =
  | { kind: 'ok'; head: PolicySnapshotHead; bindings: readonly CanonicalPageAccessBinding[] }
  | { kind: 'unresolved'; code: string; head: PolicySnapshotHead | null };

async function loadPageRows(crowi: Crowi, filter: Record<string, unknown>): Promise<Record<string, unknown>[]> {
  return guarded('page', () => crowi.model('Page').find(filter).select(DECISION_PAGE_FIELDS).read('primary').lean<Record<string, unknown>[]>().exec());
}

const entryFromRow = (row: Record<string, unknown>): PageEntry => {
  const evidence = normalizeDecisionPageEvidence(row);
  return evidence ? { kind: 'ok', evidence, persisted: hasPersistedReferenceShape(row) } : { kind: 'malformed' };
};

async function loadPagesById(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<Map<string, PageEntry>> {
  const entries = new Map<string, PageEntry>();
  for (const chunk of chunked(ids, PAGE_SCAN_CHUNK)) {
    for (const row of await loadPageRows(crowi, { _id: { $in: chunk } })) {
      const id = extractId(row._id);
      if (id) entries.set(hex(id), entryFromRow(row));
    }
  }
  for (const id of ids) if (!entries.has(hex(id))) entries.set(hex(id), { kind: 'missing' });
  return entries;
}

async function loadPagesByPath(crowi: Crowi, paths: readonly string[]): Promise<Map<string, PageEntry>> {
  const entries = new Map<string, PageEntry>();
  for (const chunk of chunked(paths, PAGE_SCAN_CHUNK)) {
    for (const row of await loadPageRows(crowi, { path: { $in: chunk } })) {
      if (typeof row.path === 'string') entries.set(row.path, entryFromRow(row));
    }
  }
  for (const path of paths) if (!entries.has(path)) entries.set(path, { kind: 'missing' });
  return entries;
}

async function loadPolicyEntry(crowi: Crowi, policyId: Types.ObjectId, withGrants: boolean): Promise<PolicyEntry> {
  let head: PolicySnapshotHead | null;
  try {
    head = await readCurrentPolicy(crowi, policyId);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'unresolved', code: err.code, head: null };
    throw err;
  }
  if (!head) return { kind: 'unresolved', code: 'policy-missing', head: null };
  return resolveHead(crowi, head, withGrants);
}

/** What a head resolves to without reading its grants, or `null` when only its grants can decide. */
function resolveHeadWithoutGrants(head: PolicySnapshotHead, withGrants: boolean): PolicyEntry | null {
  if (head.headRevision === null) return { kind: 'unresolved', code: 'null-head', head };
  if (!Number.isInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) return { kind: 'unresolved', code: 'invalid-epoch', head };
  if (!withGrants) return { kind: 'ok', head, bindings: [] };
  return null;
}

async function resolveHead(crowi: Crowi, head: PolicySnapshotHead, withGrants: boolean): Promise<PolicyEntry> {
  const known = resolveHeadWithoutRead(crowi, head, withGrants);
  if (known) return known;
  try {
    const bindings = await readCurrentPolicyGrants(crowi, head);
    rememberVerifiedBindings(crowi, head, bindings);
    return { kind: 'ok', head, bindings };
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'unresolved', code: err.code, head };
    throw err;
  }
}

/** What a head resolves to without a database read, or `null` when its snapshot has to be read. */
function resolveHeadWithoutRead(crowi: Crowi, head: PolicySnapshotHead, withGrants: boolean): PolicyEntry | null {
  const settled = resolveHeadWithoutGrants(head, withGrants);
  if (settled) return settled;
  const bindings = readVerifiedBindings(crowi, head);
  return bindings ? { kind: 'ok', head, bindings } : null;
}

/** `resolveHead` over many heads, reading the grants of every head that needs them in one batch instead of one read each. */
async function resolveHeads(crowi: Crowi, heads: readonly PolicySnapshotHead[], withGrants: boolean): Promise<PolicyEntry[]> {
  const entries = heads.map((head) => resolveHeadWithoutRead(crowi, head, withGrants));
  const pending = heads.filter((_, i) => entries[i] === null);
  if (pending.length === 0) return entries as PolicyEntry[];
  const outcomes = await readCurrentPolicyGrantsForHeads(crowi, pending);
  let next = 0;
  return entries.map((entry, i): PolicyEntry => {
    if (entry) return entry;
    const head = heads[i];
    const outcome = outcomes[next++];
    if (outcome.kind !== 'ok') return { kind: 'unresolved', code: outcome.error.code, head };
    rememberVerifiedBindings(crowi, head, outcome.bindings);
    return { kind: 'ok', head, bindings: outcome.bindings };
  });
}

/** The root's policy hex in `policies`, loading it when the direct discovery did not already return it. */
async function loadDefaultPolicy(crowi: Crowi, policies: Map<string, PolicyEntry>, withGrants: boolean): Promise<string | null> {
  for (const [key, entry] of policies) if (entry.head?.scopeKey === 'root') return key;
  let head: PolicySnapshotHead | null;
  try {
    head = await readPolicyByScope(crowi, { kind: 'root' });
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return null;
    throw err;
  }
  if (!head) return null;
  policies.set(hex(head._id), await resolveHead(crowi, head, withGrants));
  return hex(head._id);
}

/**
 * Replace each marked entry of this handle with the default composed for its owner. The entries are the handle's own:
 * the verified-bindings cache keeps what the snapshot stores, so a narrowed root is read again by the next handle.
 */
function composeDefaultPolicies(policies: Map<string, PolicyEntry>, defaultKey: string | null): void {
  const root = defaultKey === null ? undefined : policies.get(defaultKey);
  for (const [key, entry] of policies) {
    if (entry.kind !== 'ok' || !isFollowsDefaultHead(entry.head)) continue;
    const owner = followsDefaultOwnerOf(entry.head);
    if (root?.kind === 'ok' && owner) policies.set(key, { kind: 'ok', head: entry.head, bindings: composeWithDefault(root.bindings, owner) });
    else policies.set(key, { kind: 'unresolved', code: root?.kind === 'unresolved' ? root.code : 'policy-missing', head: entry.head });
  }
}

type ScopePages = { pages: Map<string, PageEntry>; redirectTargets: Map<string, PageEntry> };

/**
 * The Pages a snapshot rests on, read from the primary: for a page scope the requested Pages plus the targets
 * of their stubs, for a query the actor's claimed Pages. Every claimed Page is kept, even a missing or
 * malformed one, so a change to it reaches the fingerprint.
 */
async function loadScopePages(crowi: Crowi, scope: AccessScope, claimPageIds: readonly Types.ObjectId[]): Promise<ScopePages> {
  if (scope.kind !== 'page') return { pages: await loadPagesById(crowi, claimPageIds), redirectTargets: new Map() };

  const pages = await loadPagesById(crowi, scope.pageIds);
  return { pages, redirectTargets: await loadPagesByPath(crowi, redirectPathsOf(pages)) };
}

/** The distinct paths the stubs among `pages` redirect to. */
function redirectPathsOf(pages: ReadonlyMap<string, PageEntry>): string[] {
  const paths = new Set<string>();
  for (const entry of pages.values()) if (entry.kind === 'ok' && entry.evidence.redirectTo !== null) paths.add(entry.evidence.redirectTo);
  return [...paths];
}

/** A read that has finished, either way: starting it never leaves a rejection nobody observes. */
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

const settle = <T>(read: Promise<T>): Promise<Settled<T>> =>
  read.then(
    (value): Settled<T> => ({ ok: true, value }),
    (error: unknown): Settled<T> => ({ ok: false, error }),
  );

const take = <T>(result: Settled<T>): T => {
  if (!result.ok) throw result.error;
  return result.value;
};

const byKey = <T>([a]: [string, T], [b]: [string, T]): number => (a < b ? -1 : 1);

const scopePagesTuple = ({ pages, redirectTargets }: ScopePages) => [
  [...pages.entries()].sort(byKey).map(([key, entry]) => [key, evidenceTuple(entry)]),
  [...redirectTargets.entries()].sort(byKey).map(([path, entry]) => [path, evidenceTuple(entry)]),
];

const headTuple = (head: PolicySnapshotHead | null) => (head ? [hex(head._id), head.headRevision, head.authorizationEpoch, [...head.headPrincipals]] : null);

const evidenceTuple = (entry: PageEntry | undefined) => {
  if (!entry || entry.kind !== 'ok') return entry?.kind ?? 'missing';
  const e = entry.evidence;
  const tuple: unknown[] = [
    hex(e.pageId),
    e.redirectTo,
    e.effectiveAccessPolicyId ? hex(e.effectiveAccessPolicyId) : null,
    e.accessGeneration,
    e.accessPolicyTransition ? [hex(e.accessPolicyTransition.operationId), e.accessPolicyTransition.kind, e.accessPolicyTransition.fence] : null,
    e.status,
    e.creator ? hex(e.creator) : null,
    e.grant,
    e.grantedUsers.map(hex),
  ];
  // Only a row that stored a reference in a populated shape gets the extra element, so every other key is unchanged.
  if (!entry.persisted) tuple.push('stored-reference-shape');
  return tuple;
};

/**
 * A canonical key over the normalized decision inputs of one Page: equal keys decide equally at every level
 * below the read entry, which additionally refuses a row whose stored references are shaped like populated
 * ones. `revision` / `currentRevision` are not among them.
 */
export const decisionEvidenceKey = (evidence: DecisionPageEvidence): string => JSON.stringify(evidenceTuple({ kind: 'ok', evidence, persisted: true }));

declare const modelAccessHandleBrand: unique symbol;
/** Opaque handle to one resolved model-authority snapshot; its contents never leave this module. */
export type ModelAccessHandle = { readonly [modelAccessHandleBrand]: true };

interface HandleData {
  actorId: Types.ObjectId;
  actorHex: string;
  actorGeneration: number;
  authorityMode: RequestAuthority['mode'];
  authorityVersion: number;
  /** Set when `everyone` is missing or malformed: nothing can be decided. */
  broken: boolean;
  roleHexes: ReadonlySet<string>;
  claimHexes: ReadonlySet<string>;
  scope: { kind: 'page'; ids: readonly Types.ObjectId[]; hexes: ReadonlySet<string> } | { kind: 'query' };
  pages: Map<string, PageEntry>;
  redirectTargets: Map<string, PageEntry>;
  policies: Map<string, PolicyEntry>;
  /** The root head the marked policies were composed from. */
  defaultHead: PolicySnapshotHead | null;
  directPolicyHexes: readonly string[];
  claimPairs: readonly { pageHex: string; policyHex: string }[];
  fingerprint: string;
}

const handles = new WeakMap<object, HandleData>();

const dataOf = (handle: ModelAccessHandle): HandleData => {
  const data = handles.get(handle);
  if (!data) throw new AuthorizationModelError('foreign-handle', 'not an access handle issued by the evaluator');
  return data;
};

export type ResolveModelAccessContextResult =
  | { kind: 'ok'; handle: ModelAccessHandle }
  | { kind: 'denied'; reason: 'actor-unavailable' }
  | { kind: 'unstable'; attempts: 3 };

interface GatherInput {
  crowi: Crowi;
  actorId: Types.ObjectId;
  scope: AccessScope;
  withGrants: boolean;
}

/**
 * One pass over every version owner. `withGrants: false` is the cheap re-read: tuples only, since a head tuple pins its immutable grants.
 * Independent reads run together; each group is awaited until every read in it settled, and the first failure in declaration
 * order is rethrown, so the error never depends on which read finished first.
 */
async function gather(input: GatherInput): Promise<HandleData | 'inactive'> {
  const { crowi, actorId, scope } = input;
  // The authority is a version owner like every other input: it is read here, not carried in from the caller,
  // so a change between two passes shows up in the fingerprint.
  const authority = readRequestAuthority(crowi);

  const [activeR, everyoneR, stateR, pagesR] = await Promise.all([
    settle(readActiveUserPrimary(crowi, actorId)),
    settle(readEveryoneRole(crowi)),
    settle(readUserAuthorizationState(crowi, actorId)),
    scope.kind === 'page' ? settle(loadPagesById(crowi, scope.pageIds)) : undefined,
  ]);
  if (!take(activeR)) return 'inactive';
  const everyone = take(everyoneR);
  const state: UserAuthorizationSnapshot = take(stateR);
  const pageRows = pagesR ? take(pagesR) : null;
  const broken = !everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone';

  const claimHexes = new Set(state.claims.map((c) => hex(c.pageId)));

  let scopePages: ScopePages;
  let activeRoleHexes: Set<string>;
  const policies = new Map<string, PolicyEntry>();
  let directPolicyHexes: string[] = [];
  const claimPairs: { pageHex: string; policyHex: string }[] = [];
  const policyIdsToLoad = new Map<string, Types.ObjectId>();

  const collectPolicy = (entry: PageEntry | undefined) => {
    if (entry?.kind === 'ok' && entry.evidence.effectiveAccessPolicyId)
      policyIdsToLoad.set(hex(entry.evidence.effectiveAccessPolicyId), entry.evidence.effectiveAccessPolicyId);
  };
  const rolesOf = (roles: readonly { _id: Types.ObjectId }[]) => new Set(roles.map((role) => hex(role._id)));
  const withEveryone = (active: ReadonlySet<string>) => {
    const all = new Set(active);
    if (everyone && !broken) all.add(hex(everyone._id));
    return all;
  };

  let scopeData: HandleData['scope'];
  let roleHexes: Set<string>;
  if (scope.kind === 'page' && pageRows) {
    const ids = scope.pageIds;
    scopeData = { kind: 'page', ids, hexes: new Set(ids.map(hex)) };
    for (const entry of pageRows.values()) collectPolicy(entry);

    // A single Page's own policy does not wait for the Roles or the redirect read; with several Pages the policies are
    // read one at a time, as before, so the number of reads in flight never grows with the input.
    const parallelPolicies = ids.length === 1;
    const started = new Map<string, Promise<Settled<PolicyEntry>>>();
    const startPolicy = (key: string, id: Types.ObjectId) => {
      if (!started.has(key)) started.set(key, settle(loadPolicyEntry(crowi, id, input.withGrants)));
    };
    const rolesS = settle(readAllActiveRoles(crowi, state.roleIds));
    const redirectS = settle(loadPagesByPath(crowi, redirectPathsOf(pageRows)));
    if (parallelPolicies) for (const [key, id] of policyIdsToLoad) startPolicy(key, id);

    const redirectR = await redirectS;
    let redirectTargets = new Map<string, PageEntry>();
    if (redirectR.ok) {
      redirectTargets = redirectR.value;
      for (const entry of redirectTargets.values()) collectPolicy(entry);
      if (parallelPolicies) for (const [key, id] of policyIdsToLoad) startPolicy(key, id);
    }
    const [rolesR, ...policyRs] = await Promise.all([rolesS, ...started.values()]);
    activeRoleHexes = rolesOf(take(rolesR));
    take(redirectR);
    for (const policyR of policyRs) take(policyR);
    if (parallelPolicies) {
      for (const key of policyIdsToLoad.keys()) policies.set(key, take(await (started.get(key) as Promise<Settled<PolicyEntry>>)));
    } else {
      for (const [key, id] of policyIdsToLoad) policies.set(key, await loadPolicyEntry(crowi, id, input.withGrants));
    }
    scopePages = { pages: pageRows, redirectTargets };
    roleHexes = withEveryone(activeRoleHexes);
  } else {
    scopeData = { kind: 'query' };
    activeRoleHexes = rolesOf(await readAllActiveRoles(crowi, state.roleIds));
    roleHexes = withEveryone(activeRoleHexes);
    const principalKeys: PrincipalKey[] = [
      // Every actor reads the marked heads: who they admit is the root's answer, known only once composed.
      FOLLOWS_DEFAULT_KEY,
      principalKeyOf({ principalType: 'user', principalId: hex(actorId) }),
      ...[...roleHexes].map((principalId) => principalKeyOf({ principalType: 'role', principalId })),
    ];
    const direct: string[] = [];
    let after: Types.ObjectId | undefined;
    do {
      const page = await readPolicyHeadsByPrincipals(crowi, { principalKeys, after });
      const resolved = await resolveHeads(crowi, page.items, input.withGrants);
      page.items.forEach((head, i) => {
        policies.set(hex(head._id), resolved[i]);
        direct.push(hex(head._id));
      });
      after = page.next ?? undefined;
    } while (after);
    directPolicyHexes = direct;

    scopePages = await loadScopePages(
      crowi,
      scope,
      state.claims.map((c) => c.pageId),
    );
    for (const [pageHex, entry] of scopePages.pages) {
      if (entry.kind !== 'ok' || !entry.evidence.effectiveAccessPolicyId) continue;
      claimPairs.push({ pageHex, policyHex: hex(entry.evidence.effectiveAccessPolicyId) });
      collectPolicy(entry);
    }
    claimPairs.sort((a, b) => (a.pageHex < b.pageHex ? -1 : a.pageHex > b.pageHex ? 1 : a.policyHex < b.policyHex ? -1 : a.policyHex > b.policyHex ? 1 : 0));

    for (const [key, id] of policyIdsToLoad) {
      if (!policies.has(key)) policies.set(key, await loadPolicyEntry(crowi, id, input.withGrants));
    }
  }

  // The root is a version owner of every marked policy, and of a query (which can gain one between two reads).
  const needsDefault = scopeData.kind === 'query' || [...policies.values()].some((entry) => entry.head !== null && isFollowsDefaultHead(entry.head));
  const defaultKey = needsDefault ? await loadDefaultPolicy(crowi, policies, input.withGrants) : null;

  const fingerprint = JSON.stringify([
    hex(actorId),
    everyone ? [hex(everyone._id), everyone.membership, everyone.protected, everyone.normalizedName] : null,
    [...activeRoleHexes].sort(),
    [state.generation, state.roleIds.map(hex).sort(), state.claims.map((c) => hex(c.pageId)).sort()],
    [authority.mode, authority.version],
    ...scopePagesTuple(scopePages),
    [...policies.entries()].sort(byKey).map(([key, entry]) => [key, entry.head ? headTuple(entry.head) : [entry.kind === 'unresolved' ? entry.code : null]]),
    directPolicyHexes,
  ]);
  composeDefaultPolicies(policies, defaultKey);

  return {
    actorId,
    actorHex: hex(actorId),
    actorGeneration: state.generation,
    authorityMode: authority.mode,
    authorityVersion: authority.version,
    broken,
    roleHexes,
    claimHexes,
    scope: scopeData,
    pages: scopePages.pages,
    redirectTargets: scopePages.redirectTargets,
    policies,
    defaultHead: (defaultKey === null ? null : policies.get(defaultKey)?.head) ?? null,
    directPolicyHexes,
    claimPairs,
    fingerprint,
  };
}

/**
 * Resolve one actor's model-authority snapshot for a page set or a query. The actor must be an active
 * user; then the actor's Roles, exact claims, the policies and the Pages in scope are read from the
 * primary, and every version owner is read AGAIN before the snapshot is returned — if anything differs
 * the whole attempt is discarded, at most three times. A page-scoped snapshot whose policy cannot be
 * verified denies only the affected Pages; a query-scoped one refuses outright, because a query cannot
 * silently omit a policy it failed to read.
 */
export async function resolveModelAccessContext(crowi: Crowi, actorId: Types.ObjectId, scope: AccessScope): Promise<ResolveModelAccessContextResult> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const first = await gather({ crowi, actorId, scope, withGrants: true });
    if (first === 'inactive') return { kind: 'denied', reason: 'actor-unavailable' };
    const second = await gather({ crowi, actorId, scope, withGrants: false });
    if (second === 'inactive') return { kind: 'denied', reason: 'actor-unavailable' };
    if (first.fingerprint !== second.fingerprint) continue;

    // The Pages are read last, after every other version owner was verified again: a Page that changes while
    // the actor, Roles or policies were being re-read must not be paired with the evidence read before it.
    const finalPages = await loadScopePages(
      crowi,
      scope,
      [...first.claimHexes].map((claimHex) => new Types.ObjectId(claimHex)),
    );
    if (JSON.stringify(scopePagesTuple(finalPages)) !== JSON.stringify(scopePagesTuple(first))) continue;

    // Last read of the authority: a mode or version that moved during the passes above leaves this snapshot
    // describing an authority that is no longer in force.
    const settled = readRequestAuthority(crowi);
    if (settled.mode !== first.authorityMode || settled.version !== first.authorityVersion) continue;

    if (scope.kind === 'query') {
      const unresolved = [...first.policies.entries()].filter(([key, entry]) => entry.kind === 'unresolved' && first.directPolicyHexes.includes(key));
      if (first.broken || unresolved.length > 0) {
        throw new AuthorizationUnavailableError(
          unresolved.map(([key]) => key),
          first.broken
            ? ['everyone-invalid', ...unresolved.map(([, e]) => (e.kind === 'unresolved' ? e.code : ''))]
            : unresolved.map(([, e]) => (e.kind === 'unresolved' ? e.code : '')),
        );
      }
    }
    const handle = Object.freeze({}) as ModelAccessHandle;
    handles.set(handle, first);
    return { kind: 'ok', handle };
  }
  return { kind: 'unstable', attempts: 3 };
}

/** Public read fields of a handle that the facade mirrors onto its own opaque context. */
export function describeModelHandle(handle: ModelAccessHandle): {
  actorId: Types.ObjectId;
  actorGeneration: number;
  authorityMode: RequestAuthority['mode'];
  authorityVersion: number;
} {
  const data = dataOf(handle);
  return { actorId: data.actorId, actorGeneration: data.actorGeneration, authorityMode: data.authorityMode, authorityVersion: data.authorityVersion };
}

/** The actor's effective level under one policy: an exact user binding replaces everything, else the maximum over their Roles, `everyone` and — for a claimed Page — `linkClaimant`. */
function effectiveLevel(data: HandleData, bindings: readonly CanonicalPageAccessBinding[], pageHex: string | null): PagePermissionLevel {
  return evaluateBindingLevel({ userId: data.actorHex, roleIds: data.roleHexes, claimPageIds: data.claimHexes }, bindings, pageHex);
}

export interface ModelDecisionOptions extends Omit<PageDecisionOptions, 'lifecycle'> {
  /** Internal lifecycle selector; the public options only allow `live` and `any`. */
  lifecycle?: ReadLifecycle;
  /** `'pair'` applies the redirect stub/target rule of a point read; batch decisions leave it off. */
  redirect?: 'pair';
}

/**
 * A read-level point re-entry sees a Page in a transitional status that lifecycle hiding would otherwise
 * collapse: the command re-entering is the one that put it there. Batches and every other level never do.
 */
export function readsThroughTransitionalStatus(status: string | null, opts: { readEntry?: true; reentry?: boolean }, point: boolean): boolean {
  return point && opts.readEntry === true && opts.reentry === true && isTransitionalPageStatus(status);
}

const isLiveRealPage = (evidence: DecisionPageEvidence): boolean =>
  (evidence.status === null || evidence.status === 'published') && evidence.redirectTo === null && evidence.accessPolicyTransition === null;

/** Decide one Page (already known real, i.e. its own redirect ignored) from a handle's captured evidence. */
function decideEvidence(data: HandleData, evidence: DecisionPageEvidence, level: PagePermissionLevel, opts: ModelDecisionOptions): Decision {
  const statusException = readsThroughTransitionalStatus(evidence.status, opts, opts.redirect === 'pair');
  if (!statusException && isHiddenByLifecycle(evidence, data.actorId, opts.lifecycle ?? 'live')) return 'deny-hidden';
  if (opts.readEntry && !isReadEvidenceValid(evidence)) return 'deny-hidden';
  if (evidence.effectiveAccessPolicyId === null) return 'deny-hidden';
  const policy = data.policies.get(hex(evidence.effectiveAccessPolicyId));
  if (!policy || policy.kind !== 'ok') return 'deny-hidden';

  const effective = effectiveLevel(data, policy.bindings, hex(evidence.pageId));
  // Below READ the Page is hidden, not merely forbidden — except to a direct read of a live real Page that asked to
  // answer forbidden. A Page in trash, a draft or one in a transition stays hidden even then.
  if (compareLevel(effective, 'read') < 0) return opts.deniedRead === 'forbidden' && isLiveRealPage(evidence) ? 'deny-forbidden' : 'deny-hidden';
  if (compareLevel(effective, level) < 0) return 'deny-forbidden';
  if (evidence.accessPolicyTransition !== null && !opts.reentry) return 'pending';
  return 'allow';
}

/**
 * The model decision for one Page of a resolved handle. Batch semantics by default: a redirect stub is
 * hidden. With `redirect: 'pair'` (a point read) the stub is revealed only when both the stub and its
 * target authorize — anything else about either side hides the relationship itself.
 */
export function decideByModel(pageId: Types.ObjectId, handle: ModelAccessHandle, level: PagePermissionLevel, opts: ModelDecisionOptions = {}): Decision {
  const data = dataOf(handle);
  if (level === 'none' || data.broken) return 'deny-hidden';
  if (data.scope.kind !== 'page' || !data.scope.hexes.has(hex(pageId))) return 'deny-hidden';
  const entry = data.pages.get(hex(pageId));
  if (!entry || entry.kind !== 'ok' || (opts.readEntry && !entry.persisted)) return 'deny-hidden';
  const evidence = entry.evidence;

  if (evidence.redirectTo === null) return decideEvidence(data, evidence, level, opts);
  if (opts.redirect !== 'pair') return 'deny-hidden';

  const target = data.redirectTargets.get(evidence.redirectTo);
  if (!target || target.kind !== 'ok' || (opts.readEntry && !target.persisted) || target.evidence.pageId.equals(evidence.pageId)) return 'deny-hidden';
  const stubDecision = decideEvidence(data, evidence, level, opts);
  const targetDecision = decideEvidence(data, target.evidence, level, opts);
  return stubDecision === 'allow' && targetDecision === 'allow' ? 'allow' : 'deny-hidden';
}

/** The canonical authorization sets a query (or a search) needs for one level. */
export function collectModelAuthorizationSets(
  handle: ModelAccessHandle,
  level: PagePermissionLevel,
): { allowedPolicyIds: string[]; allowedClaims: { pageId: string; policyId: string }[] } {
  const data = dataOf(handle);
  if (data.scope.kind !== 'query') throw new AuthorizationModelError('wrong-scope', 'authorization sets require a query-scoped handle');
  if (level === 'none' || data.broken) return { allowedPolicyIds: [], allowedClaims: [] };

  // Only what the direct principal discovery itself lets through, after the exact-user override, earns a
  // whole-policy arm. Reaching a policy through a claim never widens it to the Pages nobody claimed.
  const allowedPolicyIds = data.directPolicyHexes
    .filter((key) => {
      const entry = data.policies.get(key);
      return entry?.kind === 'ok' && compareLevel(effectiveLevel(data, entry.bindings, null), level) >= 0;
    })
    .sort();
  const direct = new Set(allowedPolicyIds);

  const allowedClaims: { pageId: string; policyId: string }[] = [];
  for (const { pageHex, policyHex } of data.claimPairs) {
    if (direct.has(policyHex)) continue;
    const entry = data.policies.get(policyHex);
    if (entry?.kind !== 'ok') continue;
    if (compareLevel(effectiveLevel(data, entry.bindings, pageHex), level) >= 0) allowedClaims.push({ pageId: pageHex, policyId: policyHex });
  }
  return { allowedPolicyIds, allowedClaims };
}

/** The actor and the canonical authorization sets a read-level query is built from. A broken context is refused before any set is collected. */
export function collectModelReadFilterInputs(
  handle: ModelAccessHandle,
  level: PagePermissionLevel,
): Readonly<{ actorId: Types.ObjectId; sets: ReturnType<typeof collectModelAuthorizationSets> }> {
  const data = dataOf(handle);
  if (data.broken) throw new AuthorizationUnavailableError([], ['everyone-invalid']);
  return { actorId: data.actorId, sets: collectModelAuthorizationSets(handle, level) };
}

/**
 * The query predicate for one level: real Pages, no transition marker, inside the lifecycle whitelist, and
 * either under a policy the actor's principals earn outright or exactly one claimed Page under its current
 * policy. The conditions themselves are built by the shared leaf (`buildModelReadFilterFromSets`).
 */
export function buildModelReadPredicate(handle: ModelAccessHandle, level: PagePermissionLevel, opts: ModelDecisionOptions = {}): QueryFilter<PageDocument> {
  const { actorId, sets } = collectModelReadFilterInputs(handle, level);
  return buildModelReadFilterFromSets(actorId, sets, opts);
}

export type ModelPageDescription =
  | {
      kind: 'ok';
      pageId: Types.ObjectId;
      pageAccessGeneration: number;
      effectivePolicyId: Types.ObjectId;
      policyAuthorizationEpoch: number;
      status: DecisionPageEvidence['status'];
      creator: Types.ObjectId | null;
      /** The policy head this handle decided the Page under — the captured one, never a later read. */
      head: PolicySnapshotHead;
      /** The Page decision evidence this handle captured. */
      pageEvidence: DecisionPageEvidence;
    }
  | { kind: 'unversioned'; code: 'malformed-page-evidence' | 'unresolved-policy' };

/** What the facade needs to mint a model access vector for one in-scope Page, or why none can be minted. */
export function describeModelPage(handle: ModelAccessHandle, pageId: Types.ObjectId): ModelPageDescription {
  const data = dataOf(handle);
  const entry = data.scope.kind === 'page' && data.scope.hexes.has(hex(pageId)) ? data.pages.get(hex(pageId)) : undefined;
  if (!entry || entry.kind !== 'ok') return { kind: 'unversioned', code: 'malformed-page-evidence' };
  const evidence = entry.evidence;
  if (data.broken || evidence.effectiveAccessPolicyId === null) return { kind: 'unversioned', code: 'unresolved-policy' };
  const policy = data.policies.get(hex(evidence.effectiveAccessPolicyId));
  if (!policy || policy.kind !== 'ok') return { kind: 'unversioned', code: 'unresolved-policy' };
  return {
    kind: 'ok',
    pageId: evidence.pageId,
    pageAccessGeneration: evidence.accessGeneration,
    effectivePolicyId: evidence.effectiveAccessPolicyId,
    // A marked policy decides by the root too, so a root change has to move the vector.
    policyAuthorizationEpoch:
      isFollowsDefaultHead(policy.head) && data.defaultHead
        ? policy.head.authorizationEpoch * 2 ** 32 + data.defaultHead.authorizationEpoch
        : policy.head.authorizationEpoch,
    status: evidence.status,
    creator: evidence.creator,
    head: policy.head,
    pageEvidence: evidence,
  };
}

/**
 * Which operations a Page's current state permits at all, apart from any level or scope: the lifecycle each operation's
 * route accepts (an own draft counts as live), and for a policy change a Page that is not the top page. `readLifecycle`
 * is the lifecycle of the surface that returned the Page, which has already admitted it for reading.
 */
export function operationEligibility(
  evidence: DecisionPageEvidence,
  path: string,
  actorId: Types.ObjectId,
  readLifecycle: 'live' | 'any',
): PageOperationEligibility {
  const visibleUnder = (lifecycle: ReadLifecycle) => !isHiddenByLifecycle(evidence, actorId, lifecycle);
  return {
    readContent: visibleUnder(readLifecycle),
    addComment: visibleUnder('any'),
    editContent: visibleUnder('live'),
    revertRevision: visibleUnder('live'),
    writeAttachments: visibleUnder('any'),
    changePolicy: visibleUnder('live') && path !== '/',
  };
}

export type ModelQueryPageAccess =
  | { kind: 'ok'; accountLevel: PagePermissionLevel; eligibility: PageOperationEligibility }
  | { kind: 'unavailable' }
  | { kind: 'invalid-read' };

/**
 * The caller's account level on one Page a query-scoped handle's predicate returned, decided on the handle's resolved
 * policies and the evidence of the row itself. `invalid-read` means the row is not one the handle's read could have
 * returned (lifecycle, read evidence, redirect, transition, an unresolved policy pointer, a claim the handle captured
 * differently, or a level below read); `unavailable` means the handle cannot decide at all. A page-scoped handle is
 * refused: its Pages are described by `describeModelPage`.
 */
export function describeModelQueryPageAccess(
  handle: ModelAccessHandle,
  evidence: DecisionPageEvidence,
  path: string,
  lifecycle: 'live' | 'any',
): ModelQueryPageAccess {
  const data = dataOf(handle);
  if (data.scope.kind !== 'query') throw new AuthorizationModelError('wrong-scope', 'query page access requires a query-scoped handle');
  if (data.broken) return { kind: 'unavailable' };

  if (evidence.redirectTo !== null || evidence.accessPolicyTransition !== null) return { kind: 'invalid-read' };
  if (isHiddenByLifecycle(evidence, data.actorId, lifecycle) || !isReadEvidenceValid(evidence)) return { kind: 'invalid-read' };
  if (evidence.effectiveAccessPolicyId === null) return { kind: 'invalid-read' };
  const policy = data.policies.get(hex(evidence.effectiveAccessPolicyId));
  if (!policy || policy.kind !== 'ok') return { kind: 'invalid-read' };

  const pageHex = hex(evidence.pageId);
  if (data.claimHexes.has(pageHex)) {
    const claimed = data.pages.get(pageHex);
    if (claimed?.kind !== 'ok' || decisionEvidenceKey(claimed.evidence) !== decisionEvidenceKey(evidence)) return { kind: 'invalid-read' };
  }

  const accountLevel = effectiveLevel(data, policy.bindings, pageHex);
  if (compareLevel(accountLevel, 'read') < 0) return { kind: 'invalid-read' };
  return { kind: 'ok', accountLevel, eligibility: operationEligibility(evidence, path, data.actorId, lifecycle) };
}

/**
 * Whether a query-scoped handle still describes the current state: one pass of the same re-read `resolveModelAccessContext`
 * ends with, compared with the handle's fingerprint. An actor who is no longer active, or any moved version owner, is
 * `moved`. It never builds a replacement handle.
 */
export async function revalidateModelQueryHandle(crowi: Crowi, handle: ModelAccessHandle): Promise<'current' | 'moved'> {
  const data = dataOf(handle);
  if (data.scope.kind !== 'query') throw new AuthorizationModelError('wrong-scope', 'revalidation requires a query-scoped handle');
  const again = await gather({ crowi, actorId: data.actorId, scope: { kind: 'query' }, withGrants: false });
  return again !== 'inactive' && again.fingerprint === data.fingerprint ? 'current' : 'moved';
}

/**
 * Decide a Revision reader's Page from the version evidence the reader itself loaded, bound to that evidence: the
 * handle must be a page-scoped handle for exactly this Page, the Page it captured must be the persisted row, and
 * every decision field it captured (id, redirect, policy, generation, marker, status, creator, grant, grantedUsers)
 * must equal the evidence. Only then is the evidence decided — so the reader's later reachability check is pinned
 * to the snapshot that was authorized, never to a fresher one. A mismatch, a stub, or an unresolved policy is hidden.
 */
export function decideModelRevisionPage(
  evidence: Readonly<PageVersionEvidence>,
  handle: ModelAccessHandle,
  level: PagePermissionLevel,
  opts: ModelDecisionOptions = {},
): Decision {
  const data = dataOf(handle);
  if (level === 'none' || data.broken) return 'deny-hidden';
  const pageHex = hex(evidence.pageId);
  if (data.scope.kind !== 'page' || !data.scope.hexes.has(pageHex)) return 'deny-hidden';
  const entry = data.pages.get(pageHex);
  if (!entry || entry.kind !== 'ok' || !entry.persisted) return 'deny-hidden';
  if (decisionEvidenceKey(entry.evidence) !== decisionEvidenceKey(evidence)) return 'deny-hidden';
  if (evidence.redirectTo !== null) return 'deny-hidden';
  return decideEvidence(data, evidence, level, opts);
}

/**
 * Whether the actor may claim this Page through its link, under model authority: the handle is page-scoped for it,
 * the Page it captured is the persisted row and equals the evidence, its policy is resolved, the policy gives the
 * link-claimant principal at least `read`, and — computed with this one Page counted as claimed, for this question
 * only — the actor's effective level on it reaches `read`. An exact-user binding still wins as everywhere else, so
 * a user bound to `none` is never eligible. Nothing about the actor's real claims or context is changed.
 */
export function decideModelPageLinkClaim(evidence: Readonly<PageVersionEvidence>, handle: ModelAccessHandle): 'claim-eligible' | 'ineligible' {
  const data = dataOf(handle);
  if (data.broken) return 'ineligible';
  const pageHex = hex(evidence.pageId);
  if (data.scope.kind !== 'page' || !data.scope.hexes.has(pageHex)) return 'ineligible';
  const entry = data.pages.get(pageHex);
  if (!entry || entry.kind !== 'ok' || !entry.persisted) return 'ineligible';
  if (decisionEvidenceKey(entry.evidence) !== decisionEvidenceKey(evidence)) return 'ineligible';
  if (evidence.effectiveAccessPolicyId === null) return 'ineligible';
  const policy = data.policies.get(hex(evidence.effectiveAccessPolicyId));
  if (!policy || policy.kind !== 'ok') return 'ineligible';
  const linkClaimantReads = policy.bindings.some((binding) => binding.principalType === 'linkClaimant' && compareLevel(binding.level, 'read') >= 0);
  if (!linkClaimantReads) return 'ineligible';
  const withClaim: HandleData = { ...data, claimHexes: new Set([...data.claimHexes, pageHex]) };
  return compareLevel(effectiveLevel(withClaim, policy.bindings, pageHex), 'read') >= 0 ? 'claim-eligible' : 'ineligible';
}

/** Whether a later read of a Page still shows the decision inputs the handle captured for it. */
export function modelHandleRestsOnEvidence(handle: ModelAccessHandle, pageId: Types.ObjectId, later: DecisionPageEvidence): boolean {
  const entry = dataOf(handle).pages.get(hex(pageId));
  return entry?.kind === 'ok' && decisionEvidenceKey(entry.evidence) === decisionEvidenceKey(later);
}

/** Marker check used to drop every recipient without resolving a single actor. */
export const hasTransitionMarker = (evidence: DecisionPageEvidence): boolean => evidence.accessPolicyTransition !== null;

/**
 * Whether the actor of a resolved handle holds `level` under a policy's verified bindings, decided on the handle's
 * own principals (its active Roles, `everyone`, and an exact user binding that overrides them). A structural
 * decision about the policy itself: no Page lifecycle, no draft rule and never a link claim — a claim reaches one
 * exact Page and cannot stand in for authority over a policy.
 */
export function decideModelPolicyLevel(handle: ModelAccessHandle, bindings: readonly CanonicalPageAccessBinding[], level: PagePermissionLevel): Decision {
  const data = dataOf(handle);
  if (level === 'none' || data.broken) return 'deny-hidden';
  const effective = effectiveLevel(data, bindings, null);
  if (compareLevel(effective, 'read') < 0) return 'deny-hidden';
  return compareLevel(effective, level) >= 0 ? 'allow' : 'deny-forbidden';
}

// ---------------------------------------------------------------------------------------------
// The readers of an imported Page
// ---------------------------------------------------------------------------------------------

export type ImportedPageAccess = { kind: 'verified' } | { kind: 'mismatch' | 'unavailable'; code: string };

type ImportedAccessPass = ImportedPageAccess & { fingerprint?: string };

const USER_PAGE = 100;

const differs = (code: string): ImportedAccessPass => ({ kind: 'mismatch', code });
const unreadable = (code: string): ImportedAccessPass => ({ kind: 'unavailable', code });
const sortedText = (values: readonly string[]): string => JSON.stringify([...values].sort());

/** The status each of these accounts has now, among the two a projection can name. */
async function readProjectableStatusesPrimary(crowi: Crowi, userIds: readonly Types.ObjectId[]): Promise<Map<string, number>> {
  return guarded('user', async () => {
    const User = crowi.model('User');
    const rows = await User.find({ _id: { $in: [...userIds] }, status: { $in: [User.STATUS_ACTIVE, User.STATUS_SUSPENDED] } })
      .select('_id status')
      .read('primary')
      .lean<{ _id: Types.ObjectId; status: number }[]>()
      .exec();
    return new Map(rows.map((row) => [hex(row._id), row.status]));
  });
}

/** Whether the accounts that are active now are exactly the ones the projection covers as active: none is left to chance. */
export async function coversActiveAccounts(crowi: Crowi, coverage: ImportPageAccessCoverage): Promise<boolean> {
  const covered = new Set(coverage.principals.filter((principal) => principal.mode === 'active').map((principal) => principal.userId));
  let after: Types.ObjectId | undefined;
  let seen = 0;
  for (;;) {
    const ids = await findActiveUserIdsPrimary(crowi, { after, limit: USER_PAGE });
    for (const id of ids) if (!covered.has(hex(id))) return false;
    seen += ids.length;
    if (ids.length < USER_PAGE) break;
    after = ids[ids.length - 1];
  }
  return seen === covered.size;
}

async function importedAccessPass(
  crowi: Crowi,
  step: PlannedPageCreation,
  coverage: ImportPageAccessCoverage,
  phase: 'before-publication' | 'published',
): Promise<ImportedAccessPass> {
  const pageId = new Types.ObjectId(step.page.pageId);
  const pageHex = hex(pageId);
  const everyone = await readEveryoneRole(crowi);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone')
    return unreadable('everyone-invalid');
  const everyoneHex = hex(everyone._id);
  const evidence = await loadRawPageVersionEvidence(crowi, pageId);
  if (!evidence) return differs('page-missing');

  const own = step.policy.kind === 'own' ? step.policy.allocation : null;
  let head: PolicySnapshotHead | null;
  if (phase === 'before-publication') {
    head = own
      ? await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId })
      : await readCurrentPolicy(crowi, new Types.ObjectId(step.parentScope.policyId));
  } else {
    // The pointer, lifecycle and read evidence a reader's decision rests on.
    // No account's own draft counts here: the Page's id stands for an actor who created nothing.
    const nobody = pageId;
    if (isHiddenByLifecycle(evidence, nobody, 'live') || !isReadEvidenceValid(evidence) || evidence.accessPolicyTransition !== null)
      return differs('page-state');
    if (!evidence.effectiveAccessPolicyId) return differs('page-pointer');
    head = await readCurrentPolicy(crowi, evidence.effectiveAccessPolicyId);
    if (own ? !head?.anchorPageId?.equals(pageId) : hex(evidence.effectiveAccessPolicyId) !== step.parentScope.policyId) return differs('page-pointer');
  }
  if (!head || head.headRevision === null || hex(head._id) !== (own ? own.policyId : step.parentScope.policyId)) return differs('policy-head');
  const manifest = await readSnapshotManifest(crowi, { policyId: head._id, policyRevision: head.headRevision });
  if (manifest?.state !== 'complete') return unreadable('manifest-incomplete');
  if (manifest.bindingDigest !== coverage.policyDigest) return differs('policy-digest');
  let bindings: readonly CanonicalPageAccessBinding[];
  try {
    bindings = await readCurrentPolicyGrants(crowi, head);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return unreadable(err.code);
    throw err;
  }

  if (evaluateBindingLevel({ userId: null, roleIds: new Set([everyoneHex]), claimPageIds: new Set<string>() }, bindings, pageHex) !== coverage.everyoneLevel) {
    return differs('everyone-level');
  }

  const boundRoles = bindings.filter((b) => b.principalType === 'role' && b.principalId !== everyoneHex).map((b) => b.principalId);
  const fingerprint: unknown[] = [hex(head._id), head.headRevision, head.authorizationEpoch, everyoneHex];
  // An account whose state names a Role outside the plan's is refused before its Roles are looked at.
  const plannedRoleIds = [...new Set(coverage.principals.flatMap((principal) => principal.expectedRoleIds))].map((id) => new Types.ObjectId(id));
  const activeRoles = new Set((await readAllActiveRoles(crowi, plannedRoleIds)).map((role) => hex(role._id)));
  const User = crowi.model('User');
  for (let start = 0; start < coverage.principals.length; start += USER_PAGE) {
    const block = coverage.principals.slice(start, start + USER_PAGE);
    const userIds = block.map((principal) => new Types.ObjectId(principal.userId));
    const statuses = await readProjectableStatusesPrimary(crowi, userIds);
    const states = await readUserAuthorizationStatesByIds(crowi, userIds);
    const relationRoleIds = [...new Set([...states.flatMap((state) => state.roleIds.map(hex)), ...boundRoles])];
    const relations = new Map(
      (await readImportRoleMemberships(crowi, { userIds, roleIds: relationRoleIds.map((id) => new Types.ObjectId(id)) })).map((row) => [
        `${hex(row.roleId)}:${hex(row.userId)}`,
        row,
      ]),
    );
    for (const [index, principal] of block.entries()) {
      if (statuses.get(principal.userId) !== (principal.mode === 'active' ? User.STATUS_ACTIVE : User.STATUS_SUSPENDED)) return differs('principal-status');
      const state = states[index]!;
      const roleIds = state.roleIds.map(hex);
      if (state.generation !== principal.expectedGeneration || sortedText(roleIds) !== sortedText(principal.expectedRoleIds)) return differs('principal-state');
      if (state.claims.some((claim) => hex(claim.pageId) === pageHex)) return differs('principal-claim');
      for (const roleHex of new Set([...roleIds, ...boundRoles])) {
        const relation = relations.get(`${roleHex}:${principal.userId}`);
        const member = roleIds.includes(roleHex);
        if (member ? !relation?.present || relation.actorGeneration < 0 || relation.actorGeneration > state.generation : relation?.present) {
          return differs('principal-relation');
        }
      }
      // A suspended person is judged as they would be once active again: an exact binding still overrides their Roles.
      const level = evaluateBindingLevel(
        { userId: principal.userId, roleIds: new Set([...roleIds.filter((id) => activeRoles.has(id)), everyoneHex]), claimPageIds: new Set() },
        bindings,
        pageHex,
      );
      if (level !== principal.expectedLevel) return differs('principal-level');
      fingerprint.push([principal.userId, state.generation, [...roleIds].sort(), level]);
    }
  }

  if (!(await coversActiveAccounts(crowi, coverage))) return differs('principal-uncovered');
  return { kind: 'verified', fingerprint: JSON.stringify(fingerprint) };
}

/**
 * Whether the policy an imported Page is, or is about to be, published under gives exactly the levels the plan projected
 * to every account and to `everyone`, decided on actual primary rows. Read-only; it mints no access handle and treats
 * neither the creator nor an administrator specially.
 */
export async function verifyImportedPageAccess(
  crowi: Crowi,
  context: ImportStepContext,
  coverage: ImportPageAccessCoverage,
  phase: 'before-publication' | 'published',
): Promise<ImportedPageAccess> {
  const { step } = readImportStepContext(context);
  if (step.kind !== 'page.create') return { kind: 'unavailable', code: 'step' };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const first = await importedAccessPass(crowi, step, coverage, phase);
    if (first.kind !== 'verified') return { kind: first.kind, code: first.code };
    const second = await importedAccessPass(crowi, step, coverage, phase);
    if (second.kind !== 'verified') return { kind: second.kind, code: second.code };
    if (first.fingerprint === second.fingerprint) return { kind: 'verified' };
  }
  return { kind: 'unavailable', code: 'unstable' };
}
