import type { SerializedAccessVectorV1 } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition } from 'src/models/access-components';
import { AuthorizationModelError, sha256Hex } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex as hex } from 'src/models/page-access-canonical';
import type { PagePermissionLevel } from 'src/models/page-permission-level';
import { type DecisionPageEvidence, isReadEvidenceValid, normalizeDecisionPageEvidence, normalizeReadPageEvidence } from 'src/models/page-read-evidence';
import { isLegacyPageGrantedFor } from 'src/models/page-visibility';
import { mapWithConcurrency } from 'src/util/map-with-concurrency';
import {
  buildLifecycleClause,
  decideByModel,
  decideModelPageLinkClaim,
  decideModelPolicyLevel,
  decideModelRevisionPage,
  decisionEvidenceKey,
  describeModelHandle,
  describeModelPage,
  hasTransitionMarker,
  isHiddenByLifecycle,
  loadRawPageVersionEvidence,
  type ModelAccessHandle,
  modelHandleRestsOnEvidence,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readActiveUserPrimary,
  readRequestAuthority,
  readsThroughTransitionalStatus,
  resolveModelAccessContext,
} from './page-authorization-evaluator';

export type { RawFieldEvidence } from 'src/models/access-components';
export { buildLifecycleClause };

// Loaded on first use: the comparison reads the migration state, whose modules read this facade back.
const loadCompare = () => import('./page-access/cutover-compare');

/**
 * While the cutover compares, decide the same question under the model authority on its own and report a difference.
 * Awaited so a comparison finishes with its request, but nothing it does reaches the caller.
 */
async function compareInShadow(crowi: Crowi, run: (compare: Awaited<ReturnType<typeof loadCompare>>) => Promise<void>): Promise<void> {
  try {
    const compare = await loadCompare();
    if (!compare.isComparing(crowi)) return;
    await compare.shadow(() => run(compare));
  } catch {
    // The comparison is a report only.
  }
}

/** The model decision of one point question, resolved on its own snapshot for the shadow. */
async function shadowModelDecision(
  crowi: Crowi,
  actorId: Types.ObjectId,
  pageId: Types.ObjectId,
  decide: (handle: ModelAccessHandle) => Decision,
): Promise<Decision> {
  const resolved = await resolveModelAccessContext(crowi, actorId, { kind: 'page', pageIds: [pageId] });
  if (resolved.kind === 'denied') return 'deny-hidden';
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  return decide(resolved.handle);
}

/** A user reference as it turns up on a Page: a bare id, or a populated document. */
export type AuthorizationUserRef = Types.ObjectId | { _id: Types.ObjectId };

/**
 * A Page as callers hold it at the database boundary. Every legacy field is optional so the shape a native
 * projection returns — with properties simply absent — is accepted without a cast; absent, `undefined` and
 * `null` all mean "unset" for the read decision.
 */
export type AuthorizationPageSnapshot = {
  _id: Types.ObjectId;
  redirectTo?: string | null | undefined;
  effectiveAccessPolicyId?: Types.ObjectId | null;
  accessGeneration?: number | null;
  accessPolicyTransition?: PageAccessTransition | null;
  revision?: Types.ObjectId | null;
  currentRevision?: Types.ObjectId | null;
  status?: string | null | undefined;
  creator?: AuthorizationUserRef | null | undefined;
  grant?: number | null | undefined;
  grantedUsers?: readonly AuthorizationUserRef[] | null | undefined;
};

export type { DecisionPageEvidence } from 'src/models/page-read-evidence';

export type ReadLifecycle = 'live' | 'any' | 'notification';
export type AuthorizePageReadOptions = {
  lifecycle?: 'live' | 'any';
  reentry?: boolean;
  /**
   * `'forbidden'` answers a live, published real Page the actor holds below `read` on as forbidden rather than hidden.
   * Only the direct read of one Page by its path or id sets it: a Page occupies its path whether or not the caller may
   * read it (a second Page cannot be created there), so that read cannot hide it. Every other surface keeps hiding it.
   */
  deniedRead?: 'forbidden';
};
export type ReadViewerOptions = { lifecycle?: 'live' | 'any' };

/**
 * The facade's internal options. `readEntry` marks a decision reached through a read-level adapter entry
 * point: only those apply the read-evidence conditions and the re-entry status exception. The adapters
 * set it from the resolved level; no public option carries it, and a direct `decide` call never infers it.
 */
export type PageDecisionOptions = AuthorizePageReadOptions & { readEntry?: true };

export type Decision = 'allow' | 'deny-hidden' | 'deny-forbidden' | 'pending';

export type AccessScope = Readonly<{ kind: 'page'; pageIds: readonly Types.ObjectId[] }> | Readonly<{ kind: 'query' }>;

/**
 * Where a Page is being created: the Page whose subtree it joins, or `null` for a place no Page stands for yet.
 * This is a different question from `AccessScope`, which bounds what a context loaded; nothing is synthesized
 * for a `null` scope.
 */
export type CreationScope = AuthorizationPageSnapshot | null;

const accessContextBrand: unique symbol = Symbol('AccessContext');

/** The service-created, frozen description of one resolved authorization snapshot. It cannot be built outside this module. */
export type AccessContext = Readonly<{
  actorId: Types.ObjectId;
  actorGeneration: number;
  authorityMode: 'legacy' | 'model';
  authorityVersion: number;
  scope: AccessScope;
  readonly [accessContextBrand]: true;
}>;

export type ResolveAccessContextResult =
  | { kind: 'ok'; context: AccessContext }
  | { kind: 'denied'; reason: 'actor-unavailable' }
  | { kind: 'unstable'; attempts: 3 };

export type LegacyAccessVector = {
  authorityMode: 'legacy';
  pageId: Types.ObjectId;
  pageAccessGeneration: number;
  effectivePolicyId: Types.ObjectId | null;
  actorId: Types.ObjectId;
  authorityVersion: number;
  legacyPageAuthorizationDigest: string;
};

export type ModelAccessVector = {
  authorityMode: 'model';
  pageId: Types.ObjectId;
  pageAccessGeneration: number;
  effectivePolicyId: Types.ObjectId;
  policyAuthorizationEpoch: number;
  actorId: Types.ObjectId;
  actorAuthorizationGeneration: number;
  authorityVersion: number;
  pageLifecycleDigest: string;
};

export type AccessVector = LegacyAccessVector | ModelAccessVector;

/**
 * The readonly facts of the primary Page row the probe's decisions rest on: taken from the same evidence that passed
 * the final consistency read, never from a separate read.
 */
export type CollabProbeFacts = Readonly<{
  epoch: number;
  status: string | null;
  creatorId: string | null;
  contentType: 'markdown' | 'artifact';
}>;

export type CollabAuthorizationProbeResult =
  | { kind: 'versioned'; decisions: { read: Decision; edit: Decision }; vector: AccessVector; facts: CollabProbeFacts }
  | {
      kind: 'unversioned-deny';
      decisions: { read: 'deny-hidden'; edit: 'deny-hidden' };
      code: 'malformed-page-evidence' | 'unresolved-policy' | 'actor-unavailable';
    };

export type CollabAuthorizationProbe = (page: AuthorizationPageSnapshot, actorId: Types.ObjectId) => Promise<CollabAuthorizationProbeResult>;

export interface PageAuthorizationService {
  resolveAccessContext(actorId: Types.ObjectId, scope: AccessScope): Promise<ResolveAccessContextResult>;
  decide(page: AuthorizationPageSnapshot, context: AccessContext, level: PagePermissionLevel, opts?: PageDecisionOptions): Promise<Decision>;
  decideMany(
    pages: readonly AuthorizationPageSnapshot[],
    context: AccessContext,
    level: PagePermissionLevel,
    opts?: PageDecisionOptions,
  ): Promise<Map<string, Decision>>;
  filterRecipients(page: AuthorizationPageSnapshot, actorIds: readonly Types.ObjectId[]): Promise<{ allowed: Types.ObjectId[]; dropped: Types.ObjectId[] }>;
  createCollabAuthorizationProbe(): CollabAuthorizationProbe;
  /**
   * Decide a level for the place a new Page would be created. `null` is the root of the hierarchy with no Page
   * standing for it: legacy authority answers from the level alone, model authority hides it until the hierarchy
   * leaf resolves the parent scope. A real scope Page is decided as that Page, under a context resolved for it.
   */
  decideScope(scope: CreationScope, context: AccessContext, level: PagePermissionLevel): Promise<Decision>;
  /**
   * Whether the actor may claim this Page through its link — an extra eligibility the shared-link entry checks on
   * its own, never a read decision. The Page must be seeded, a published real Page in no transition, not the
   * actor's own, with readable evidence; legacy authority then requires a restricted grant, model authority a
   * link-claimant binding the claim would make reach `read`.
   */
  decidePageLinkClaim(page: Readonly<PageVersionEvidence>, context: AccessContext): Promise<'claim-eligible' | 'ineligible'>;
  /**
   * The structural decision about a policy itself: whether the context's actor holds `level` under these verified
   * bindings. Model authority only — it answers `deny-hidden` for a legacy context, whose structural rule is the
   * legacy ACL of each Page and is decided by the caller with `isLegacyPageGrantedFor`.
   */
  decidePolicyLevel(bindings: readonly CanonicalPageAccessBinding[], context: AccessContext, level: PagePermissionLevel): Promise<Decision>;
  /** Decide a Revision reader's Page on the version evidence the reader loaded, and on nothing read afterwards. */
  decideRevisionPage(
    evidence: Readonly<PageVersionEvidence>,
    context: AccessContext,
    level: PagePermissionLevel,
    opts?: PageDecisionOptions,
  ): Promise<Decision>;
}

/** A Page snapshot carrying exactly the decision fields of version evidence. */
export function snapshotOfEvidence(evidence: Readonly<PageVersionEvidence>): AuthorizationPageSnapshot {
  return {
    _id: evidence.pageId,
    redirectTo: evidence.redirectTo,
    effectiveAccessPolicyId: evidence.effectiveAccessPolicyId,
    accessGeneration: evidence.accessGeneration,
    accessPolicyTransition: evidence.accessPolicyTransition,
    status: evidence.status,
    creator: evidence.creator,
    grant: evidence.grant,
    grantedUsers: evidence.grantedUsers,
  };
}

/** The authorization state kept changing across every retry; nothing was decided. Carries no identifiers. */
export class AuthorizationUnstableError extends AuthorizationModelError {
  constructor() {
    super('unstable', 'authorization state kept changing during evaluation');
  }
}

/** A context or handle that this service did not create. */
class ForeignAccessContextError extends AuthorizationModelError {
  constructor() {
    super('foreign-context', 'not an access context created by the authorization service');
  }
}

interface ContextRecord {
  crowi: Crowi;
  actorId: Types.ObjectId;
  mode: 'legacy' | 'model';
  handle: ModelAccessHandle | null;
  pageHexes: ReadonlySet<string> | null;
}

/** Private state behind each public context: the opaque handle and the scope, unreachable from the context object. */
const contexts = new WeakMap<object, ContextRecord>();

/**
 * The model handle behind a context this service created for `crowi`: null for a legacy context, which holds none.
 * Internal: lets a read adapter hand the snapshot that authorized a Page to a later projection in the same request.
 */
export function modelHandleOfContext(crowi: Crowi, context: AccessContext): ModelAccessHandle | null {
  const record = contexts.get(context);
  if (!record || record.crowi !== crowi) throw new ForeignAccessContextError();
  return record.handle;
}

function createAccessContext(record: ContextRecord, fields: { actorGeneration: number; authorityVersion: number; scope: AccessScope }): AccessContext {
  const scope: AccessScope =
    fields.scope.kind === 'page' ? Object.freeze({ kind: 'page', pageIds: Object.freeze([...fields.scope.pageIds]) }) : Object.freeze({ kind: 'query' });
  const context = Object.freeze({
    actorId: record.actorId,
    actorGeneration: fields.actorGeneration,
    authorityMode: record.mode,
    authorityVersion: fields.authorityVersion,
    scope,
    [accessContextBrand]: true,
  }) as AccessContext;
  contexts.set(context, record);
  return context;
}

const uniqueIds = (ids: readonly Types.ObjectId[]): Types.ObjectId[] => {
  const seen = new Set<string>();
  const unique: Types.ObjectId[] = [];
  for (const id of ids) {
    if (!seen.has(hex(id))) {
      seen.add(hex(id));
      unique.push(id);
    }
  }
  return unique;
};

/**
 * The legacy read rule for one Page as a pure function of its evidence: lifecycle and draft hiding first, then
 * the binary grant rule, then the transition overlay. `none` is not a legacy level and is always refused. Every
 * requested level (`read` .. `manage`) shares the one binary decision until the cutover. A read-level entry
 * additionally hides evidence `isReadEvidenceValid` refuses, before the grant rule can answer forbidden.
 */
function decideLegacyEvidence(
  evidence: DecisionPageEvidence,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  opts: { lifecycle?: ReadLifecycle; reentry?: boolean; readEntry?: true },
  point = false,
): Decision {
  if (level === 'none') return 'deny-forbidden';
  const statusException = readsThroughTransitionalStatus(evidence.status, opts, point);
  if (!statusException && isHiddenByLifecycle(evidence, actorId, opts.lifecycle ?? 'live')) return 'deny-hidden';
  if (opts.readEntry && !isReadEvidenceValid(evidence)) return 'deny-hidden';
  if (!isLegacyPageGrantedFor({ grant: evidence.grant, creator: evidence.creator, grantedUsers: evidence.grantedUsers }, actorId)) return 'deny-forbidden';
  if (hasTransitionMarker(evidence) && !opts.reentry) return 'pending';
  return 'allow';
}

/**
 * The evidence a legacy decision reads: a read-level entry uses what was captured from the raw row the
 * snapshot was hydrated from, every other caller the snapshot as it stands.
 */
const legacyEvidenceOf = (page: AuthorizationPageSnapshot, opts: { readEntry?: true }): DecisionPageEvidence | null =>
  opts.readEntry ? normalizeReadPageEvidence(page) : normalizeDecisionPageEvidence(page);

/** Legacy point decision: the caller's snapshot decides for itself — a redirect stub is judged as the Page it is, and its target is never loaded. */
export function decideLegacyPoint(
  page: AuthorizationPageSnapshot,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  opts: PageDecisionOptions & { lifecycle?: ReadLifecycle } = {},
): Decision {
  const evidence = legacyEvidenceOf(page, opts);
  if (!evidence) return 'deny-hidden';
  return decideLegacyEvidence(evidence, actorId, level, opts, true);
}

/** Legacy batch decision: only real Pages are decided; a redirect stub is hidden. */
export function decideLegacyBatchItem(
  page: AuthorizationPageSnapshot,
  actorId: Types.ObjectId,
  level: PagePermissionLevel,
  opts: PageDecisionOptions & { lifecycle?: ReadLifecycle } = {},
): Decision {
  const evidence = legacyEvidenceOf(page, opts);
  if (!evidence || evidence.redirectTo !== null) return 'deny-hidden';
  return decideLegacyEvidence(evidence, actorId, level, opts);
}

/** `SHA-256` over `['page-lifecycle-v1', status|null, creatorHex|null]` — the inputs that decide draft visibility and the lifecycle whitelist. */
function pageLifecycleDigest(status: DecisionPageEvidence['status'], creator: Types.ObjectId | null): string {
  return sha256Hex(JSON.stringify(['page-lifecycle-v1', status, creator ? hex(creator) : null]));
}

/** `SHA-256` over the four legacy decision inputs in stored order; the grantedUsers order is part of it on purpose. */
function legacyPageAuthorizationDigest(evidence: DecisionPageEvidence): string {
  return sha256Hex(
    JSON.stringify([
      'legacy-page-authorization-v1',
      evidence.grant,
      evidence.grantedUsers.map(hex),
      evidence.status,
      evidence.creator ? hex(evidence.creator) : null,
    ]),
  );
}

/**
 * The wire form of an access vector. Only a `versioned` probe result carries a vector, so an unversioned
 * denial cannot be serialized: there is nothing to serialize.
 */
export function serializeAccessVectorV1(vector: AccessVector): SerializedAccessVectorV1 {
  if (vector.authorityMode === 'legacy') {
    return {
      version: 1,
      authorityMode: 'legacy',
      pageId: hex(vector.pageId),
      pageAccessGeneration: vector.pageAccessGeneration,
      effectivePolicyId: vector.effectivePolicyId ? hex(vector.effectivePolicyId) : null,
      actorId: hex(vector.actorId),
      authorityVersion: vector.authorityVersion,
      legacyPageAuthorizationDigest: vector.legacyPageAuthorizationDigest,
    };
  }
  return {
    version: 1,
    authorityMode: 'model',
    pageId: hex(vector.pageId),
    pageAccessGeneration: vector.pageAccessGeneration,
    effectivePolicyId: hex(vector.effectivePolicyId),
    policyAuthorizationEpoch: vector.policyAuthorizationEpoch,
    actorId: hex(vector.actorId),
    actorAuthorizationGeneration: vector.actorAuthorizationGeneration,
    authorityVersion: vector.authorityVersion,
    pageLifecycleDigest: vector.pageLifecycleDigest,
  };
}

const PROBE_ATTEMPTS = 3;
const RECIPIENT_CHUNK = 512;
const RECIPIENT_CONCURRENCY = 8;

const unversionedProbeDenial = (code: 'malformed-page-evidence' | 'unresolved-policy' | 'actor-unavailable'): CollabAuthorizationProbeResult => ({
  kind: 'unversioned-deny',
  decisions: { read: 'deny-hidden', edit: 'deny-hidden' },
  code,
});

class Service implements PageAuthorizationService {
  constructor(private readonly crowi: Crowi) {}

  async resolveAccessContext(actorId: Types.ObjectId, scope: AccessScope): Promise<ResolveAccessContextResult> {
    const authority = readRequestAuthority(this.crowi);
    const canonicalScope: AccessScope = scope.kind === 'page' ? { kind: 'page', pageIds: uniqueIds(scope.pageIds) } : { kind: 'query' };
    const pageHexes = canonicalScope.kind === 'page' ? new Set(canonicalScope.pageIds.map(hex)) : null;

    if (authority.mode === 'legacy') {
      // Legacy authority decides from the caller's own snapshots: no user, page or policy read happens here.
      const context = createAccessContext(
        { crowi: this.crowi, actorId, mode: 'legacy', handle: null, pageHexes },
        { actorGeneration: 0, authorityVersion: authority.version, scope: canonicalScope },
      );
      return { kind: 'ok', context };
    }

    const resolved = await resolveModelAccessContext(this.crowi, actorId, canonicalScope);
    if (resolved.kind !== 'ok') return resolved;
    const facts = describeModelHandle(resolved.handle);
    const context = createAccessContext(
      { crowi: this.crowi, actorId, mode: 'model', handle: resolved.handle, pageHexes },
      { actorGeneration: facts.actorGeneration, authorityVersion: facts.authorityVersion, scope: canonicalScope },
    );
    return { kind: 'ok', context };
  }

  private recordOf(context: AccessContext): ContextRecord {
    const record = contexts.get(context);
    if (!record || record.crowi !== this.crowi) throw new ForeignAccessContextError();
    return record;
  }

  async decide(page: AuthorizationPageSnapshot, context: AccessContext, level: PagePermissionLevel, opts: PageDecisionOptions = {}): Promise<Decision> {
    const record = this.recordOf(context);
    // Only a page-scoped context can decide a Page, and only the Pages it was resolved for; anything else is
    // hidden without loading a thing.
    if (record.pageHexes === null || !record.pageHexes.has(hex(page._id))) return 'deny-hidden';
    if (record.mode === 'legacy') {
      const legacy = decideLegacyPoint(page, record.actorId, level, opts);
      await compareInShadow(this.crowi, (compare) =>
        compare.comparePageDecisions(this.crowi, {
          surface: 'point',
          level,
          pageId: page._id,
          actorId: record.actorId,
          legacy,
          model: () =>
            shadowModelDecision(this.crowi, record.actorId, page._id, (handle) => decideByModel(page._id, handle, level, { ...opts, redirect: 'pair' })),
        }),
      );
      return legacy;
    }
    if (!record.handle) return 'deny-hidden';
    return decideByModel(page._id, record.handle, level, { ...opts, redirect: 'pair' });
  }

  async decidePageLinkClaim(page: Readonly<PageVersionEvidence>, context: AccessContext): Promise<'claim-eligible' | 'ineligible'> {
    const record = this.recordOf(context);
    if (record.pageHexes === null || !record.pageHexes.has(hex(page.pageId))) return 'ineligible';
    const common =
      page.revision !== null &&
      (page.status === null || page.status === 'published') &&
      page.redirectTo === null &&
      page.accessPolicyTransition === null &&
      page.historyTransition === null &&
      !(page.creator !== null && page.creator.equals(record.actorId)) &&
      isReadEvidenceValid(page);
    if (!common) return 'ineligible';
    if (record.mode === 'legacy') {
      const legacy = page.grant === 2 ? 'claim-eligible' : 'ineligible';
      await compareInShadow(this.crowi, (compare) =>
        compare.comparePageDecisions(this.crowi, {
          surface: 'link-claim',
          level: 'read',
          pageId: page.pageId,
          actorId: record.actorId,
          legacy,
          model: async () => {
            const resolved = await resolveModelAccessContext(this.crowi, record.actorId, { kind: 'page', pageIds: [page.pageId] });
            if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
            return resolved.kind === 'ok' ? decideModelPageLinkClaim(page, resolved.handle) : 'ineligible';
          },
        }),
      );
      return legacy;
    }
    if (!record.handle) return 'ineligible';
    return decideModelPageLinkClaim(page, record.handle);
  }

  async decideScope(scope: CreationScope, context: AccessContext, level: PagePermissionLevel): Promise<Decision> {
    const record = this.recordOf(context);
    if (scope === null) {
      if (record.mode !== 'legacy') return 'deny-hidden';
      return level === 'none' ? 'deny-forbidden' : 'allow';
    }
    return this.decide(scope, context, level);
  }

  async decidePolicyLevel(bindings: readonly CanonicalPageAccessBinding[], context: AccessContext, level: PagePermissionLevel): Promise<Decision> {
    const record = this.recordOf(context);
    if (record.mode !== 'model' || !record.handle) return 'deny-hidden';
    return decideModelPolicyLevel(record.handle, bindings, level);
  }

  async decideRevisionPage(
    evidence: Readonly<PageVersionEvidence>,
    context: AccessContext,
    level: PagePermissionLevel,
    opts: PageDecisionOptions = {},
  ): Promise<Decision> {
    const record = this.recordOf(context);
    if (record.pageHexes === null || !record.pageHexes.has(hex(evidence.pageId))) return 'deny-hidden';
    // A stub has no Revisions of its own to read; its target is never followed from here.
    if (evidence.redirectTo !== null) return 'deny-hidden';
    if (record.mode === 'legacy') {
      const legacy = decideLegacyPoint(snapshotOfEvidence(evidence), record.actorId, level, opts);
      await compareInShadow(this.crowi, (compare) =>
        compare.comparePageDecisions(this.crowi, {
          surface: 'revision',
          level,
          pageId: evidence.pageId,
          actorId: record.actorId,
          legacy,
          model: () =>
            shadowModelDecision(this.crowi, record.actorId, evidence.pageId, (handle) =>
              decideModelRevisionPage(evidence, handle, level, { ...opts, redirect: 'pair' }),
            ),
        }),
      );
      return legacy;
    }
    if (!record.handle) return 'deny-hidden';
    return decideModelRevisionPage(evidence, record.handle, level, { ...opts, redirect: 'pair' });
  }

  async decideMany(
    pages: readonly AuthorizationPageSnapshot[],
    context: AccessContext,
    level: PagePermissionLevel,
    opts: PageDecisionOptions = {},
  ): Promise<Map<string, Decision>> {
    const record = this.recordOf(context);
    const decisions = new Map<string, Decision>();
    for (const page of pages) {
      const key = hex(page._id);
      if (decisions.has(key)) continue;
      if (record.pageHexes === null || !record.pageHexes.has(key)) decisions.set(key, 'deny-hidden');
      else if (record.mode === 'legacy') decisions.set(key, decideLegacyBatchItem(page, record.actorId, level, opts));
      else decisions.set(key, record.handle ? decideByModel(page._id, record.handle, level, opts) : 'deny-hidden');
    }
    if (record.mode === 'legacy' && record.pageHexes !== null && pages.length > 0) {
      const scoped = uniqueIds(pages.map((page) => page._id)).filter((id) => record.pageHexes?.has(hex(id)));
      await compareInShadow(this.crowi, async (compare) => {
        const resolved = await resolveModelAccessContext(this.crowi, record.actorId, { kind: 'page', pageIds: scoped });
        const attempt = new compare.CompareAttempt();
        for (const pageId of scoped) {
          await compare.comparePageDecisions(this.crowi, {
            surface: 'batch',
            level,
            pageId,
            actorId: record.actorId,
            legacy: decisions.get(hex(pageId)) ?? 'deny-hidden',
            model: async () => {
              if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
              return resolved.kind === 'ok' ? decideByModel(pageId, resolved.handle, level, opts) : 'deny-hidden';
            },
            attempt,
          });
        }
      });
    }
    return decisions;
  }

  async filterRecipients(
    page: AuthorizationPageSnapshot,
    actorIds: readonly Types.ObjectId[],
  ): Promise<{ allowed: Types.ObjectId[]; dropped: Types.ObjectId[] }> {
    const unique = uniqueIds(actorIds);
    const allowed: Types.ObjectId[] = [];
    const dropped: Types.ObjectId[] = [];

    // Facts about the Page itself decide for every recipient at once: an unreadable, redirecting or
    // mid-transition Page notifies nobody, and no actor context needs resolving to know it.
    const evidence = normalizeDecisionPageEvidence(page);
    if (!evidence || evidence.redirectTo !== null || hasTransitionMarker(evidence)) return { allowed, dropped: unique };

    const authority = readRequestAuthority(this.crowi);
    const decideOne = async (actorId: Types.ObjectId): Promise<Decision> => {
      if (authority.mode === 'legacy') return decideLegacyEvidence(evidence, actorId, 'read', { lifecycle: 'notification' });
      try {
        const resolved = await resolveModelAccessContext(this.crowi, actorId, { kind: 'page', pageIds: [evidence.pageId] });
        return resolved.kind === 'ok' ? decideByModel(evidence.pageId, resolved.handle, 'read', { lifecycle: 'notification' }) : 'deny-hidden';
      } catch {
        // One recipient failing to resolve must not decide anyone else's outcome.
        return 'deny-hidden';
      }
    };

    for (let start = 0; start < unique.length; start += RECIPIENT_CHUNK) {
      const chunk = unique.slice(start, start + RECIPIENT_CHUNK);
      const decisions = await mapWithConcurrency(chunk, RECIPIENT_CONCURRENCY, decideOne);
      chunk.forEach((actorId, i) => (decisions[i] === 'allow' ? allowed : dropped).push(actorId));
    }
    if (authority.mode === 'legacy') {
      // The selection above is what is delivered; the shadow only decides the same recipients again and reports.
      await compareInShadow(this.crowi, async (compare) => {
        const attempt = new compare.CompareAttempt();
        const allowedHexes = new Set(allowed.map(hex));
        for (const actorId of unique) {
          await compare.comparePageDecisions(this.crowi, {
            surface: 'recipient',
            level: 'read',
            pageId: evidence.pageId,
            actorId,
            legacy: allowedHexes.has(hex(actorId)) ? 'allow' : 'deny-forbidden',
            model: () =>
              shadowModelDecision(this.crowi, actorId, evidence.pageId, (handle) =>
                decideByModel(evidence.pageId, handle, 'read', { lifecycle: 'notification' }),
              ),
            attempt,
          });
        }
      });
    }
    return { allowed, dropped };
  }

  createCollabAuthorizationProbe(): CollabAuthorizationProbe {
    return async (page, actorId) => {
      for (let attempt = 1; attempt <= PROBE_ATTEMPTS; attempt++) {
        const outcome = await this.probeOnce(page, actorId);
        if (outcome !== 'changed') {
          if (outcome.kind === 'versioned' && outcome.vector.authorityMode === 'legacy') await this.compareProbe(page, actorId, outcome.decisions);
          return outcome;
        }
      }
      throw new AuthorizationUnstableError();
    };
  }

  /** The shadow of a legacy collaboration probe: the read and edit decisions under the model authority, reported only. */
  private async compareProbe(page: AuthorizationPageSnapshot, actorId: Types.ObjectId, decisions: { read: Decision; edit: Decision }): Promise<void> {
    await compareInShadow(this.crowi, async (compare) => {
      const attempt = new compare.CompareAttempt();
      for (const level of ['read', 'edit'] as const) {
        await compare.comparePageDecisions(this.crowi, {
          surface: 'collab',
          level,
          pageId: page._id,
          actorId,
          legacy: decisions[level],
          model: () =>
            shadowModelDecision(this.crowi, actorId, page._id, (handle) =>
              decideByModel(page._id, handle, level, level === 'read' ? { lifecycle: 'any', readEntry: true } : { lifecycle: 'any' }),
            ),
          attempt,
        });
      }
    });
  }

  /** One probe attempt; `'changed'` means something it rests on moved before it was final, so nothing may be minted from it. */
  private async probeOnce(page: AuthorizationPageSnapshot, actorId: Types.ObjectId): Promise<CollabAuthorizationProbeResult | 'changed'> {
    const authority = readRequestAuthority(this.crowi);

    if (!(await readActiveUserPrimary(this.crowi, actorId))) return unversionedProbeDenial('actor-unavailable');

    // Both authorities need the full native evidence to be sound before anything is minted: a row whose
    // content pointers or collab epoch cannot be understood yields no vector even when its permission
    // fields look fine. A redirect stub has no content to edit, so no collaboration token is minted for one.
    let fresh: Awaited<ReturnType<typeof loadRawPageVersionEvidence>>;
    try {
      fresh = await loadRawPageVersionEvidence(this.crowi, page._id);
    } catch (err) {
      if (err instanceof PageEvidenceMalformedError) return unversionedProbeDenial('malformed-page-evidence');
      throw err;
    }
    if (!fresh || fresh.redirectTo !== null || fresh.contentType === 'malformed') return unversionedProbeDenial('malformed-page-evidence');

    // The read decision is a read-level entry under either authority: a row whose stored references or read evidence
    // an ordinary read refuses is hidden here too. The edit decision keeps the level's own semantics — the protected
    // write path decides edit the same way and never applies the read-entry conditions.
    const readEntryHidden = !fresh.readEntryValid;
    const decisionsOf = (read: Decision, edit: Decision): { read: Decision; edit: Decision } => ({ read: readEntryHidden ? 'deny-hidden' : read, edit });

    // Whether a later read of the Page still shows the evidence the decisions below were computed from.
    let restsOn: (later: DecisionPageEvidence) => boolean;
    let decided: Omit<Extract<CollabAuthorizationProbeResult, { kind: 'versioned' }>, 'facts'>;
    if (authority.mode === 'legacy') {
      restsOn = (later) => decisionEvidenceKey(later) === decisionEvidenceKey(fresh);
      decided = {
        kind: 'versioned',
        decisions: decisionsOf(
          decideLegacyEvidence(fresh, actorId, 'read', { lifecycle: 'any', readEntry: true }),
          decideLegacyEvidence(fresh, actorId, 'edit', { lifecycle: 'any' }),
        ),
        vector: {
          authorityMode: 'legacy',
          pageId: fresh.pageId,
          pageAccessGeneration: fresh.accessGeneration,
          effectivePolicyId: fresh.effectiveAccessPolicyId,
          actorId,
          authorityVersion: authority.version,
          legacyPageAuthorizationDigest: legacyPageAuthorizationDigest(fresh),
        },
      };
    } else {
      const resolved = await resolveModelAccessContext(this.crowi, actorId, { kind: 'page', pageIds: [page._id] });
      if (resolved.kind === 'denied') return unversionedProbeDenial('actor-unavailable');
      if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
      const description = describeModelPage(resolved.handle, page._id);
      if (description.kind === 'unversioned') return unversionedProbeDenial(description.code);
      const facts = describeModelHandle(resolved.handle);
      restsOn = (later) => modelHandleRestsOnEvidence(resolved.handle, page._id, later);
      decided = {
        kind: 'versioned',
        decisions: decisionsOf(
          decideByModel(page._id, resolved.handle, 'read', { lifecycle: 'any', readEntry: true }),
          decideByModel(page._id, resolved.handle, 'edit', { lifecycle: 'any' }),
        ),
        vector: {
          authorityMode: 'model',
          pageId: description.pageId,
          pageAccessGeneration: description.pageAccessGeneration,
          effectivePolicyId: description.effectivePolicyId,
          policyAuthorizationEpoch: description.policyAuthorizationEpoch,
          actorId,
          actorAuthorizationGeneration: facts.actorGeneration,
          authorityVersion: facts.authorityVersion,
          pageLifecycleDigest: pageLifecycleDigest(description.status, description.creator),
        },
      };
    }

    // The actor must still be active after the decision: a suspension that landed while the Page and
    // policy were being read must not survive into a minted vector.
    if (!(await readActiveUserPrimary(this.crowi, actorId))) return unversionedProbeDenial('actor-unavailable');

    // Then the authority and the Page are read one last time. Anything that moved discards the attempt, so a
    // Page made private while the actor was being re-checked never yields the allow decided from its old state.
    const settled = readRequestAuthority(this.crowi);
    if (settled.mode !== authority.mode || settled.version !== authority.version) return 'changed';
    let final: Awaited<ReturnType<typeof loadRawPageVersionEvidence>>;
    try {
      final = await loadRawPageVersionEvidence(this.crowi, page._id);
    } catch (err) {
      // A row that became unreadable is a change too; the next attempt reports it through the ordinary path.
      if (err instanceof PageEvidenceMalformedError) return 'changed';
      throw err;
    }
    if (!final || final.redirectTo !== null || !restsOn(final)) return 'changed';
    if (
      final.collabLifecycleVersion !== fresh.collabLifecycleVersion ||
      final.contentType !== fresh.contentType ||
      final.readEntryValid !== fresh.readEntryValid
    ) {
      return 'changed';
    }
    return {
      ...decided,
      facts: Object.freeze({
        epoch: final.collabLifecycleVersion,
        status: final.status,
        creatorId: final.creator ? hex(final.creator) : null,
        contentType: final.contentType === 'artifact' ? 'artifact' : 'markdown',
      }),
    };
  }
}

const services = new WeakMap<Crowi, PageAuthorizationService>();

/** The one authorization facade of a Crowi instance. */
export function getPageAuthorizationService(crowi: Crowi): PageAuthorizationService {
  let service = services.get(crowi);
  if (!service) {
    service = new Service(crowi);
    services.set(crowi, service);
  }
  return service;
}
