import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageTransitionSourceDigestInputs, RawFieldEvidence } from 'src/models/access-components';
import { guarded, isObjectId, isRecord, sameObjectIdList, sha256Hex } from 'src/models/authorization-model-support';
import type { AuthorizationOperationDocument } from 'src/models/authorization-operation';
import { findPendingMutationOperationPrimary, readAuthorizationOperationPrimary, readRepairCorrelation } from 'src/models/authorization-operation';
import type { PageDocument } from 'src/models/page';
import { objectIdHex } from 'src/models/page-access-canonical';
import { GRANT_PUBLIC, GRANT_RESTRICTED } from 'src/models/page-grants';
import { addPageLinkClaim, removePageLinkClaim } from 'src/models/page-link-claim';
import { deletePageLinkShare } from 'src/models/page-link-share';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import {
  compareAndSetClaims,
  discardPageLinkClaimSlot,
  findUserIdsWithPageClaimPrimary,
  promotePageLinkClaimSlot,
  readPageLinkClaimSlotPrimary,
  readUserAuthorizationState,
  reconcileActorRelations,
  reservePageLinkClaimSlot,
} from 'src/models/user-authorization-state';
import { changePageVisibility, isSeededPointer } from 'src/service/page-history/commands/visibility';
import { createLogger } from 'src/util/logger';
import { AuthorizationUnstableError, getPageAuthorizationService, snapshotOfEvidence } from '../page-authorization';
import {
  loadRawPageVersionEvidence,
  loadRawPageWriteSnapshot,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  type RawPageWriteSnapshot,
  readRequestAuthority,
} from '../page-authorization-evaluator';
import { authorizePageRead } from '../page-authorization-read';
import { authorizePageMutation } from '../page-authorization-write';
import { getActivationSnapshot } from './activation-snapshot';
import { isTopPagePath } from './anchor-resolver';
import {
  type AuthorizationOperationPorts,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  beginAuthorizationOperation,
  completeAuthorizationOperation,
  completeRepairedOperation,
  consumeFreshStartPermit,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type DurableIntentEvidenceInspector,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  isRepairContext,
  type OperationHandle,
  parseCommonIntent,
  prepareRepairObligations,
  type RepairDispatch,
  type ResumeOutcome,
  readOperationProgress,
  renewOperation,
  runAuditObligation,
  runInvalidationObligation,
} from './authorization-operations';
import { assertLegacyAuthorizationWritable, CutoverError, isAuthorizationFrozenError } from './cutover-state';
import { clearPageAccessTransition, computeFence, setPageAccessTransitionFromSource } from './page-transition';
import { createPageTransitionResumer } from './page-transition-resumer';

/**
 * The permission-changing Page mutations: a Page's visibility (`PUT /pages/grant`) and a link holder's claim
 * (`POST /pages/link-access`). Both run as authorization operations once the `page-marker-producers` arm is on;
 * before that, each keeps its compatibility path — the visibility command's own compare-and-set, and a Page-only
 * claim at this module's own site — so the same requests are allowed and refused in both modes, save the seed and
 * capacity rules.
 *
 * Which operation a request drives is decided once (E-1): a pending operation of the same actor, command family
 * and Page that has NOT latched its domain change is the request's own earlier attempt — resumed when the request
 * is the same, refused when it differs; once that change latched, every request starts a new operation from the
 * Page as it stands, and the older operation's remaining obligations are left to the dispatcher and the sweep.
 */

const VISIBILITY = 'legacy-visibility' as const;
const CLAIM_ADD = 'link-claim-add' as const;
const CLAIM_REMOVE = 'link-claim-remove' as const;
const CLAIM_FAMILY = [CLAIM_ADD, CLAIM_REMOVE] as const;

/** How many times one invocation retries an actor or Page compare-and-set that lost to another write. */
const STEP_ATTEMPTS = 3;

const newOwner = (): string => `request:${randomBytes(8).toString('hex')}`;
const newIdempotencyKey = (): string => `server-${randomBytes(16).toString('hex')}`;
const fingerprintOf = (command: string, pageId: Types.ObjectId, input: Record<string, unknown>): string =>
  sha256Hex(JSON.stringify([command, objectIdHex(pageId), input]));

async function nullWhenMalformed<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return null;
    throw err;
  }
}

const loadEvidence = (crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null> =>
  nullWhenMalformed(loadRawPageVersionEvidence(crowi, pageId));

/** One primary read of a Page as both the evidence a request is decided on and the projection its response echoes. */
const loadSnapshot = (crowi: Crowi, pageId: Types.ObjectId): Promise<RawPageWriteSnapshot | null> => nullWhenMalformed(loadRawPageWriteSnapshot(crowi, pageId));

/**
 * The Page a response shows, built from the one row the request decided on (or confirmed its write on) with the
 * values the request itself wrote laid over it. It is never read again afterwards: a later body or ACL change by
 * another request cannot mix into it. The populated Revision is the one that row's own pointer names.
 */
async function responsePageOf(
  crowi: Crowi,
  snapshot: RawPageWriteSnapshot,
  overlay: { grant?: number; grantedUsers?: readonly Types.ObjectId[]; releaseMarker?: boolean } = {},
): Promise<PageDocument> {
  const Page = crowi.model('Page');
  const row: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(snapshot.projection)) row[key] = Array.isArray(value) ? [...value] : value;
  if (overlay.grant !== undefined) row.grant = overlay.grant;
  if (overlay.grantedUsers) row.grantedUsers = [...overlay.grantedUsers];
  if (overlay.releaseMarker) row.accessPolicyTransition = null;
  return Page.populatePageData(Page.hydrate(row) as PageDocument, null);
}

/** Generation 0 is `0` or a missing field; any other generation is matched exactly. */
const generationClause = (generation: number): Record<string, unknown> =>
  generation === 0 ? { $or: [{ accessGeneration: 0 }, { accessGeneration: { $exists: false } }] } : { accessGeneration: generation };

const dispatchContextOf = (ports: AuthorizationOperationPorts): DispatchContext => ({ ports, portNotRegistered: () => undefined });

/** How long a request waits, past its latch, for the obligations before it answers anyway. */
const FOLLOW_UP_WAIT_MS = 1000;

/** What an entry point may be given besides the request: the ports, and how long it waits on the work after its latch. */
export interface MutationOperationOptions {
  ports?: AuthorizationOperationPorts;
  followUpWaitMs?: number;
}

/**
 * How a run treats the work after its latch (the invalidation attempt, the marker's release, the audit, completion).
 * The dispatcher and the sweep wait for it: its outcome is theirs to report. A request does not: its answer was
 * decided by the latch, so the work runs on and is waited for at most `waitMs`, and neither its failure nor its delay
 * reaches the answer. Whatever it leaves stays on the same operation for the dispatcher and the sweep.
 */
type AfterLatch = (crowi: Crowi, finish: () => Promise<ResumeOutcome>) => Promise<ResumeOutcome>;

const awaitAfterLatch: AfterLatch = (_crowi, finish) => finish();

const detachAfterLatch =
  (waitMs: number): AfterLatch =>
  async (crowi, finish) => {
    const settled = finish().catch((err: unknown): ResumeOutcome => {
      createLogger('crowi:authorization:mutation').warn('the work after a latched page mutation failed and is left to the sweep', {
        errorName: err instanceof Error ? err.name : 'unknown',
      });
      return 'pending';
    });
    crowi.trackSideEffect(settled);
    let timer: NodeJS.Timeout | undefined;
    const elapsed = new Promise<ResumeOutcome>((resolve) => {
      timer = setTimeout(() => resolve('pending'), waitMs);
      timer.unref();
    });
    try {
      return await Promise.race([settled, elapsed]);
    } finally {
      clearTimeout(timer);
    }
  };

// ---------------------------------------------------------------------------------------------
// E-1: which operation a request drives
// ---------------------------------------------------------------------------------------------

type Acquired = { operation: AuthorizationOperationDocument; token: string; permit: FreshStartPermit | null };

type Selection =
  | { kind: 'acquired'; acquired: Acquired }
  /** An earlier attempt is held by another holder, or its state could not be judged: nothing is guessed. */
  | { kind: 'pending' }
  /** An earlier attempt that has not latched asked for something else: neither is replaced, nothing new is started. */
  | { kind: 'input-mismatch' }
  | { kind: 'invalid' }
  /** A new operation's own authorization (or its seeded / eligibility condition) refused it on the Page as it stands. */
  | { kind: 'refused'; outcome: 'not-found' | 'retry' | 'top-page-public-only' };

/** What a new request starts from: the intent built on the Page it was just authorized on, or why it may not start. */
type NewIntent = { kind: 'intent'; intent: Record<string, unknown> } | { kind: 'refused'; outcome: 'not-found' | 'retry' | 'top-page-public-only' };

/** Whether an unlatched earlier attempt is in fact past its latch boundary by the primary's evidence. */
type LatchEvidence = 'latched' | 'not-latched' | 'unknown';

interface SelectInput {
  kind: 'page-transition' | 'claim-change';
  actorId: Types.ObjectId;
  pageId: Types.ObjectId;
  family: readonly (typeof VISIBILITY | typeof CLAIM_ADD | typeof CLAIM_REMOVE)[];
  command: typeof VISIBILITY | typeof CLAIM_ADD | typeof CLAIM_REMOVE;
  input: Record<string, unknown>;
  /**
   * Authorizes a new request on the Page as it stands now and builds its intent from that same read. Runs on every
   * branch that starts a new operation — never skipped because an earlier attempt of the actor was found.
   */
  buildIntent: () => Promise<NewIntent>;
  /**
   * Reads the primary for a domain change of the resumed attempt whose latch was not saved — whichever command of the
   * family that attempt is. A change that landed is past the latch boundary: the latch is supplemented and the
   * request starts a new operation instead.
   */
  latchEvidence?: (operation: AuthorizationOperationDocument) => Promise<LatchEvidence>;
}

const sameInput = (operation: AuthorizationOperationDocument, command: string, input: Record<string, unknown>): boolean =>
  operation.command === command && isRecord(operation.intent) && JSON.stringify(operation.intent.input) === JSON.stringify(input);

/**
 * E-1. The actor's earlier attempt is classified before anything is decided anew, since its own marker may be what
 * hides the Page. An unlatched one is resumed (or refused for a different input); one that latched — by its saved
 * progress, or by the primary's evidence of a change whose latch was not yet saved — leaves the request to start a
 * new operation, which is authorized on the Page as it stands.
 */
async function selectOperation(crowi: Crowi, select: SelectInput): Promise<Selection> {
  const actorKey = objectIdHex(select.actorId);
  const candidates = await findPendingMutationOperationPrimary(crowi, { actorKey, command: select.family, pageId: select.pageId });
  const earlier = candidates.find((operation) => readOperationProgress(operation).domainApplied !== true);
  if (earlier) {
    // The earlier attempt's latch is classified before its input is compared: one whose change landed is past the
    // boundary whatever this request asks for, and a request that differs is refused only while the earlier attempt
    // is still its own unapplied attempt. A refusal takes no lease, so the actor's own resend is not kept waiting.
    const pre = sameInput(earlier, select.command, select.input) ? 'resend' : await preclassifyDifferentRequest(crowi, earlier, select);
    if (pre === 'input-mismatch' || pre === 'pending') return { kind: pre };
    if (pre !== 'past') {
      const selected = await takeEarlierAttempt(crowi, earlier, select);
      if (selected) return selected;
    }
  }

  const built = await select.buildIntent();
  if (built.kind === 'refused') return built;
  const begun = await beginAuthorizationOperation(crowi, {
    kind: select.kind,
    actorKey,
    command: select.command,
    idempotencyKey: newIdempotencyKey(),
    requestFingerprint: fingerprintOf(select.command, select.pageId, select.input),
    intent: built.intent,
    owner: newOwner(),
  });
  if (begun.kind === 'created') return { kind: 'acquired', acquired: { operation: begun.operation, token: begun.token, permit: begun.freshStartPermit } };
  if (begun.kind === 'invalid-envelope') return { kind: 'invalid' };
  return { kind: 'pending' };
}

/**
 * Take the earlier attempt's lease and settle it: resumed when it is still unapplied (and this request is its resend),
 * or its latch supplemented when the primary shows its change landed. Null when the request goes on as a new one.
 */
async function takeEarlierAttempt(crowi: Crowi, earlier: AuthorizationOperationDocument, select: SelectInput): Promise<Selection | null> {
  const actorKey = objectIdHex(select.actorId);
  const begun = await beginAuthorizationOperation(crowi, {
    kind: select.kind,
    actorKey,
    command: earlier.command,
    idempotencyKey: earlier.idempotencyKey,
    requestFingerprint: earlier.requestFingerprint,
    intent: earlier.intent as Record<string, unknown>,
    owner: newOwner(),
  });
  if (begun.kind === 'busy') return { kind: 'pending' };
  if (begun.kind === 'resume') {
    // Read again under the lease: a latch that landed after the search means this request is a new one.
    if (readOperationProgress(begun.operation).domainApplied !== true) {
      const evidence = select.latchEvidence ? await select.latchEvidence(begun.operation) : 'not-latched';
      if (evidence === 'unknown') return { kind: 'pending' };
      if (evidence === 'not-latched') {
        if (!sameInput(begun.operation, select.command, select.input)) return { kind: 'input-mismatch' };
        return { kind: 'acquired', acquired: { operation: begun.operation, token: begun.token, permit: null } };
      }
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      if ((await advanceOperationProgress(handle, { firstDurableStep: true, domainApplied: true })) === 'lease-lost') return { kind: 'pending' };
    }
  } else if (begun.kind === 'created') {
    if (!sameInput(begun.operation, select.command, select.input)) return { kind: 'input-mismatch' };
    return { kind: 'acquired', acquired: { operation: begun.operation, token: begun.token, permit: begun.freshStartPermit } };
  } else if (begun.kind !== 'replay') {
    return { kind: 'pending' };
  }
  return null;
}

/**
 * A request that differs from the actor's earlier attempt, judged without that attempt's lease: `past` when the
 * attempt ended or saved its latch, `latched` when only the primary's evidence shows its change landed (its lease is
 * then taken to supplement the latch), the refusal when it is still unapplied, and pending when that cannot be told.
 * Either of the first two starts a new operation.
 */
async function preclassifyDifferentRequest(
  crowi: Crowi,
  earlier: AuthorizationOperationDocument,
  select: SelectInput,
): Promise<'past' | 'latched' | 'input-mismatch' | 'pending'> {
  let current: AuthorizationOperationDocument | null;
  try {
    current = await readAuthorizationOperationPrimary(crowi, earlier._id);
  } catch {
    return 'pending';
  }
  if (!current || current.state !== 'pending' || readOperationProgress(current).domainApplied === true) return 'past';
  const evidence = select.latchEvidence ? await select.latchEvidence(current) : 'not-latched';
  if (evidence === 'unknown') return 'pending';
  return evidence === 'latched' ? 'latched' : 'input-mismatch';
}

// ---------------------------------------------------------------------------------------------
// Visibility (D-3 / V-1)
// ---------------------------------------------------------------------------------------------

export interface LegacyVisibilityInput {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  toGrant: number;
  /** The edit channel; it becomes the history event's source. */
  source?: string;
}

export type LegacyVisibilityOutcome =
  /** The domain change is applied: the response may report success with this Page. */
  | { kind: 'applied'; page: PageDocument }
  | { kind: 'not-found' }
  /** Nothing of this request was applied and it may be retried as is (an unseeded Page, a lost race, a pending earlier attempt). */
  | { kind: 'retry' }
  /** The top page `/` is always public: any other grant is refused before an operation exists. */
  | { kind: 'top-page-public-only' };

/** The fixed parts of a visibility operation, read back from its stored intent. */
interface VisibilityIntent {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  toGrant: number;
  editSource: string | undefined;
  targetDigest: string;
  target: { grant: number; grantedUsers: Types.ObjectId[] };
  source: PageTransitionSourceDigestInputs;
  claimantIds: Types.ObjectId[];
}

function readVisibilityIntent(operation: Pick<AuthorizationOperationDocument, 'intent' | 'command'>): VisibilityIntent | null {
  if (operation.command !== VISIBILITY || !isRecord(operation.intent)) return null;
  const intent = operation.intent;
  const transition = intent.transition as Record<string, unknown> | undefined;
  const target = transition?.target as Record<string, unknown> | undefined;
  const source = intent.source as PageTransitionSourceDigestInputs | undefined;
  if (typeof intent.pageId !== 'string' || !isObjectId(intent.actorId) || !isRecord(intent.input) || typeof intent.input.toGrant !== 'number') return null;
  if (!transition || transition.kind !== 'visibility' || typeof transition.targetDigest !== 'string' || !target || typeof target.grant !== 'number')
    return null;
  if (!Array.isArray(target.grantedUsers) || !target.grantedUsers.every(isObjectId)) return null;
  if (!isRecord(source) || typeof source.sourceGeneration !== 'number' || typeof source.path !== 'string') return null;
  if (!Array.isArray(intent.claimantIds) || !intent.claimantIds.every(isObjectId)) return null;
  return {
    pageId: new Types.ObjectId(intent.pageId),
    actorId: intent.actorId,
    toGrant: intent.input.toGrant,
    editSource: typeof intent.editSource === 'string' ? intent.editSource : undefined,
    targetDigest: transition.targetDigest,
    target: { grant: target.grant, grantedUsers: target.grantedUsers as Types.ObjectId[] },
    source,
    claimantIds: intent.claimantIds as Types.ObjectId[],
  };
}

const presentOr = <T>(evidence: RawFieldEvidence<T>): RawFieldEvidence<T> => (evidence.present ? { present: true, value: evidence.value } : { present: false });

/** The Page-local source a visibility marker is pinned to, taken from one primary read. */
function sourceOfEvidence(evidence: PageVersionEvidence): PageTransitionSourceDigestInputs {
  const generation = evidence.raw.accessGeneration;
  return {
    sourceGeneration: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    effectiveAccessPolicyId: presentOr(evidence.raw.effectiveAccessPolicyId),
    path: evidence.path,
    status: presentOr(evidence.raw.status as RawFieldEvidence<string | null>),
    creator: presentOr(evidence.raw.creator),
    grant: presentOr(evidence.raw.grant as RawFieldEvidence<number | null>),
    grantedUsers: evidence.raw.grantedUsers.present ? { present: true, value: [...evidence.raw.grantedUsers.value] } : { present: false },
  };
}

/** Every actor whose claim or reservation names the Page, together with every user the Page itself lists, deduplicated and sorted. */
async function enumerateClaimants(crowi: Crowi, pageId: Types.ObjectId, listed: readonly Types.ObjectId[]): Promise<Types.ObjectId[]> {
  const byHex = new Map<string, Types.ObjectId>();
  for (const id of listed) byHex.set(objectIdHex(id), id);
  let after: Types.ObjectId | null = null;
  do {
    const page = await findUserIdsWithPageClaimPrimary(crowi, pageId, { after });
    for (const id of page.items) byHex.set(objectIdHex(id), id);
    after = page.nextAfter;
  } while (after);
  return [...byHex.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, id]) => id);
}

/** The listed users a new grant leaves: none for public, else the actor and the creator (once each). */
function targetListedUsers(toGrant: number, actorId: Types.ObjectId, creator: Types.ObjectId | null): Types.ObjectId[] {
  if (toGrant === GRANT_PUBLIC) return [];
  const users = [actorId];
  if (creator && !creator.equals(actorId)) users.push(creator);
  return users;
}

/**
 * Change an existing Page's visibility. The actor needs `manage` on the Page. A Page whose seed has not landed
 * is refused with nothing written (W-3b) — its visibility is the one the creation is about to write. With the
 * marker arm off the visibility command's compare-and-set applies the change directly; with it on, the change
 * runs as a `page-transition` operation of the `legacy-visibility` command (V-1).
 */
export async function runLegacyVisibilityOperation(
  crowi: Crowi,
  input: LegacyVisibilityInput,
  options: MutationOperationOptions = {},
): Promise<LegacyVisibilityOutcome> {
  // F-1: a frozen cutover (and the model authority after it) accepts no legacy visibility change. The Page is still
  // decided first, so a caller who could not see it is answered not-found exactly as before, and the refusal comes
  // before any operation is selected, begun or resent.
  const frozen = await refuseFrozenVisibility(crowi, input);
  if (frozen) return frozen;
  // E-1: with the marker arm on, the actor's own unlatched attempt is resumed (or refused for a different input)
  // under the authorization it was accepted with; every new operation is decided again, at `manage`, on the Page as
  // it stands — see `buildIntent` below.
  if (getActivationSnapshot(crowi).arms['page-marker-producers']) {
    return runMarkedVisibility(crowi, input, options.ports ?? createDefaultAuthorizationPorts(), detachAfterLatch(options.followUpWaitMs ?? FOLLOW_UP_WAIT_MS));
  }
  const evidence = await loadEvidence(crowi, input.pageId);
  if (!evidence) return { kind: 'not-found' };
  const decision = await authorizeVisibilityChange(crowi, evidence, input.actorId, input.toGrant);
  if (decision !== 'allow') return { kind: decision };

  // Before the write: a change that then fails costs only a new share URL, never a stale key that still works.
  await deletePageLinkShare(crowi, input.pageId);
  const outcome = await changePageVisibility(crowi, { pageId: input.pageId, toGrant: input.toGrant, actor: input.actorId, source: input.source });
  if (outcome.status === 'not-found') return { kind: 'not-found' };
  if (outcome.status !== 'committed') return { kind: 'retry' };
  requestCompatibilityInvalidation(crowi, options.ports ?? createDefaultAuthorizationPorts(), input.pageId);
  return { kind: 'applied', page: outcome.page };
}

/**
 * Without the marker arm there is no operation to carry an invalidation obligation, so the re-check of the Page's
 * live realtime connections is requested once, best-effort: the periodic re-check still converges a lost request, and
 * nothing it raises reaches the visibility change that already committed.
 */
function requestCompatibilityInvalidation(crowi: Crowi, ports: AuthorizationOperationPorts, pageId: Types.ObjectId): void {
  const pageHex = objectIdHex(pageId);
  ports.invalidationPublisher(crowi, { kind: 'page', pageId: pageHex }).catch(() => {
    createLogger('crowi:authorization:mutation').debug('compatibility visibility invalidation was not accepted', { pageId: pageHex });
  });
}

/** The not-found answer a frozen visibility change still gives to a caller who cannot manage the Page; otherwise throws the freeze. */
async function refuseFrozenVisibility(crowi: Crowi, input: LegacyVisibilityInput): Promise<LegacyVisibilityOutcome | null> {
  try {
    assertLegacyAuthorizationWritable(crowi, { kind: 'visibility' });
    return null;
  } catch (err) {
    if (!isAuthorizationFrozenError(err)) throw err;
  }
  const evidence = await loadEvidence(crowi, input.pageId);
  if (!evidence) return { kind: 'not-found' };
  const decision = await authorizePageMutation(crowi, snapshotOfEvidence(evidence), input.actorId, 'manage');
  if (decision !== 'allow') return { kind: 'not-found' };
  throw new CutoverError('authorization-frozen');
}

/** A new visibility request on the Page as read: `manage`, the top page kept public, then the W-3b seeded condition. */
async function authorizeVisibilityChange(
  crowi: Crowi,
  evidence: PageVersionEvidence,
  actorId: Types.ObjectId,
  toGrant: number,
): Promise<'allow' | 'not-found' | 'retry' | 'top-page-public-only'> {
  const decision = await authorizePageMutation(crowi, snapshotOfEvidence(evidence), actorId, 'manage');
  if (decision !== 'allow') return 'not-found';
  if (isTopPagePath(evidence.path) && toGrant !== GRANT_PUBLIC) return 'top-page-public-only';
  if (!isSeededPointer(evidence.raw.revision.present ? evidence.raw.revision.value : undefined)) return 'retry';
  return 'allow';
}

async function runMarkedVisibility(
  crowi: Crowi,
  input: LegacyVisibilityInput,
  ports: AuthorizationOperationPorts,
  afterLatch: AfterLatch,
): Promise<LegacyVisibilityOutcome> {
  const selection = await selectOperation(crowi, {
    kind: 'page-transition',
    actorId: input.actorId,
    pageId: input.pageId,
    family: [VISIBILITY],
    command: VISIBILITY,
    input: { toGrant: input.toGrant },
    buildIntent: async () => {
      const evidence = await loadEvidence(crowi, input.pageId);
      if (!evidence) return { kind: 'refused', outcome: 'not-found' };
      const decision = await authorizeVisibilityChange(crowi, evidence, input.actorId, input.toGrant);
      if (decision !== 'allow') return { kind: 'refused', outcome: decision };
      const source = sourceOfEvidence(evidence);
      const listed = source.grantedUsers.present ? [...source.grantedUsers.value] : [];
      const target = { grant: input.toGrant, grantedUsers: targetListedUsers(input.toGrant, input.actorId, evidence.creator) };
      const pageHex = objectIdHex(input.pageId);
      const intent = {
        pageId: pageHex,
        input: { toGrant: input.toGrant },
        actorId: input.actorId,
        editSource: input.source ?? null,
        audit: null,
        invalidation: { kind: 'page', pageId: pageHex },
        transition: {
          kind: 'visibility',
          targetDigest: sha256Hex(JSON.stringify(['visibility-v1', pageHex, target.grant, target.grantedUsers.map(objectIdHex)])),
          region: { kind: 'pages', pageIds: [pageHex] },
          target,
        },
        source,
        claimantIds: await enumerateClaimants(crowi, input.pageId, listed),
      };
      return { kind: 'intent', intent };
    },
  });
  if (selection.kind === 'refused') return { kind: selection.outcome };
  if (selection.kind !== 'acquired') return { kind: 'retry' };
  const { operation, token, permit } = selection.acquired;
  const sink: VisibilitySink = {};
  const outcome = await executeVisibility(crowi, operation, token, dispatchContextOf(ports), permit, { sink, afterLatch });
  return visibilityResponse(crowi, operation, outcome, sink);
}

type VisibilityRun = ResumeOutcome | 'before-start-busy';

/** What an HTTP run keeps for its answer: the Page as it stood under the operation's own marker, the change applied, and whether its latch was recorded. */
interface VisibilitySink {
  applied?: RawPageWriteSnapshot;
  latched?: boolean;
}

/**
 * The HTTP view of a run: success exactly when this run recorded the domain change's latch, whatever is left of the
 * obligations. The Page answered is the row read under the operation's own marker just before the latch — no content
 * writer can move it while the marker stands — with the target laid over it and the marker shown released.
 */
async function visibilityResponse(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  outcome: VisibilityRun,
  sink: VisibilitySink,
): Promise<LegacyVisibilityOutcome> {
  if (outcome === 'before-start-busy') return { kind: 'not-found' };
  const intent = readVisibilityIntent(operation);
  if (!intent || sink.latched !== true || !sink.applied) return { kind: 'retry' };
  const page = await responsePageOf(crowi, sink.applied, { grant: intent.target.grant, grantedUsers: intent.target.grantedUsers, releaseMarker: true });
  return { kind: 'applied', page };
}

/** Whether the operation's own marker still stands on the Page (the durable trace a before-start failure must not ignore). */
async function failOperation(
  handle: OperationHandle,
  permit: FreshStartPermit | null,
  code: string,
  inspector: DurableIntentEvidenceInspector,
): Promise<ResumeOutcome> {
  const outcome = permit
    ? await failAuthorizationOperationBeforeStart(handle.crowi, handle.operation, handle.token, permit, inspector, { code })
    : await failAuthorizationOperationAfterConflict(handle.crowi, handle.id, handle.token, inspector, { code });
  return outcome === 'must-resume' ? 'pending' : outcome;
}

const visibilityEvidenceInspector: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const intent = readVisibilityIntent(operation);
  if (!intent) return { kind: 'indeterminate', code: 'corrupt-evidence' };
  const progress = readOperationProgress(operation);
  if (progress.domainApplied === true) return { kind: 'applied-current' };
  const evidence = await loadEvidence(crowi, intent.pageId);
  if (evidence?.accessPolicyTransition?.operationId.equals(operation._id)) return { kind: 'prepared-only' };
  return progress.visibilityWritten === true ? { kind: 'indeterminate', code: 'corrupt-evidence' } : { kind: 'absent' };
};

const failVisibility = (handle: OperationHandle, permit: FreshStartPermit | null, code: string): Promise<ResumeOutcome> =>
  failOperation(handle, permit, code, visibilityEvidenceInspector);

/**
 * Drive one visibility operation from its progress: the marker on the fixed source; the domain write (and its event)
 * under the marker; the removal barrier of every claimant; the latch; then at least one invalidation attempt, the
 * marker's release, the audit, and completion once every obligation is done. A resumed holder continues from the
 * first step its progress does not show; nothing latched is applied again.
 */
async function executeVisibility(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext,
  permit: FreshStartPermit | null,
  http?: { sink: VisibilitySink; afterLatch: AfterLatch },
): Promise<VisibilityRun> {
  const sink = http?.sink;
  const handle = createOperationHandle(crowi, operation, token);
  const intent = readVisibilityIntent(operation);
  const common = parseCommonIntent(operation.intent);
  if (!intent || !common.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(crowi, operation, token, 'visibility-intent-invalid');
    return failed === 'failed' ? 'failed' : 'lease-lost';
  }
  const fence = computeFence({
    operationId: handle.id,
    kind: 'visibility',
    targetDigest: intent.targetDigest,
    pageId: intent.pageId,
    sourceDigestInputs: intent.source,
  });
  const markerGeneration = intent.source.sourceGeneration + 1;

  // 1. The marker, installed on the source the operation fixed.
  if (handle.progress.applyStarted !== true) {
    if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
    const placed = await setPageAccessTransitionFromSource(crowi, {
      operationId: handle.id,
      kind: 'visibility',
      targetDigest: intent.targetDigest,
      pageId: intent.pageId,
      source: intent.source,
    });
    if (placed.kind !== 'set') {
      const failed = await failVisibility(handle, permit, placed.kind === 'source-moved' ? 'source-moved' : placed.kind === 'busy' ? 'busy' : placed.kind);
      return placed.kind === 'busy' && failed === 'failed' ? 'before-start-busy' : failed;
    }
    if (permit) consumeFreshStartPermit(permit);
    if ((await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true })) === 'lease-lost') return 'lease-lost';
  }

  // 2. The domain write and its event, pinned to the marker and to the fixed source.
  if (handle.progress.visibilityWritten !== true) {
    if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
    const written = await changePageVisibility(crowi, {
      mode: 'marker',
      pageId: intent.pageId,
      actor: intent.actorId,
      source: intent.editSource,
      operationId: handle.id,
      marker: {
        'accessPolicyTransition.operationId': handle.id,
        'accessPolicyTransition.fence': fence,
        'accessPolicyTransition.kind': 'visibility',
        accessGeneration: markerGeneration,
      },
      fixedSource: {
        grant: intent.source.grant.present ? intent.source.grant.value : null,
        grantedUsers: intent.source.grantedUsers.present ? intent.source.grantedUsers.value : null,
        creator: intent.source.creator.present ? intent.source.creator.value : null,
      },
      target: intent.target,
    });
    if (written.status === 'contended') return 'pending';
    if (written.status !== 'committed' && !(written.status === 'noop' && written.reason === 'already-applied')) {
      const flagged = await advanceOperationProgress(handle, { recovery: 'required', recoveryCode: 'visibility-domain-write' });
      return flagged === 'lease-lost' ? 'lease-lost' : 'pending';
    }
    if ((await advanceOperationProgress(handle, { firstDurableStep: true, visibilityWritten: true })) === 'lease-lost') return 'lease-lost';
  }

  // 3. The removal barrier of every claimant and of the share record, then the latch.
  if (handle.progress.domainApplied !== true) {
    // Any change of visibility ends the link that was handed out; a later change back asks for a new key.
    await deletePageLinkShare(crowi, intent.pageId);
    for (const claimant of intent.claimantIds) {
      const step = await removeClaimBarrier(handle, claimant, intent.pageId);
      if (step !== 'applied') return step;
    }
    if (sink) {
      // The HTTP answer is read here, under the own marker and before the latch: a failure leaves the request
      // unlatched (a retry), never a latched change the request could not answer.
      let applied: RawPageWriteSnapshot | null;
      try {
        applied = await loadSnapshot(crowi, intent.pageId);
      } catch {
        return 'pending';
      }
      const atTarget =
        applied !== null &&
        applied.evidence.accessPolicyTransition?.operationId.equals(handle.id) === true &&
        applied.evidence.grant === intent.target.grant &&
        sameObjectIdList(applied.evidence.grantedUsers, intent.target.grantedUsers);
      if (!atTarget || !applied) return 'pending';
      sink.applied = applied;
    }
    if ((await advanceOperationProgress(handle, { domainApplied: true })) === 'lease-lost') return 'lease-lost';
    if (sink) sink.latched = true;
  }

  // 4. After the latch: one invalidation attempt, the release, the audit, completion.
  return (http?.afterLatch ?? awaitAfterLatch)(crowi, () => finishVisibility(handle, intent, context));
}

/**
 * V-1 step 5, after the latch: at least one invalidation attempt, then the marker's release whatever that attempt
 * said (a failed or unsaved attempt included — a failing port alone must not keep the Page hidden), the audit, and
 * completion once every obligation is done.
 */
async function finishVisibility(handle: OperationHandle, intent: VisibilityIntent, context: DispatchContext): Promise<ResumeOutcome> {
  const crowi = handle.crowi;
  let invalidation: Awaited<ReturnType<typeof runInvalidationObligation>>;
  try {
    invalidation = await runInvalidationObligation(handle, context);
  } catch {
    invalidation = 'pending';
  }
  if (invalidation === 'lease-lost') return 'lease-lost';
  const evidence = await loadEvidence(crowi, intent.pageId);
  const marker = evidence?.accessPolicyTransition;
  if (marker && marker.operationId.equals(handle.id)) {
    const cleared = await clearPageAccessTransition(crowi, {
      pageId: intent.pageId,
      marker,
      targetDigest: intent.targetDigest,
      kind: 'visibility',
      mode: 'applied',
      final: { grant: intent.target.grant, grantedUsers: intent.target.grantedUsers },
      renew: () => renewOperation(handle),
    });
    if (cleared.kind === 'lease-lost') return 'lease-lost';
    if (cleared.kind !== 'cleared') {
      const flagged = await advanceOperationProgress(handle, {
        recovery: 'required',
        recoveryCode: 'marker-source-mismatch',
        recoveryPageId: objectIdHex(intent.pageId),
      });
      return flagged === 'lease-lost' ? 'lease-lost' : 'pending';
    }
  }
  return finishWithObligations(handle, context, invalidation);
}

/**
 * The end every mutation operation shares once its domain (Page, claimants, marker, reservation) is done: the audit,
 * then completion once the invalidation is accepted too. Under a maintenance repair the result is fixed as the
 * candidate first, and only that repair's maintenance run ends the operation with it.
 */
async function finishWithObligations(
  handle: OperationHandle,
  context: DispatchContext,
  invalidation: Awaited<ReturnType<typeof runInvalidationObligation>>,
): Promise<ResumeOutcome> {
  const repairing = isRepairContext(context, handle.operation);
  if (repairing) {
    const prepared = await prepareRepairObligations(handle, context, { kind: 'applied' });
    if (prepared !== 'prepared') return prepared === 'lease-lost' ? 'lease-lost' : 'pending';
  }
  const audit = await runAuditObligation(handle, context);
  if (audit === 'lease-lost') return 'lease-lost';
  if (audit !== 'done' || invalidation !== 'done') return 'pending';
  if (repairing) {
    const repaired = await completeRepairedOperation(handle, context.repair as RepairDispatch);
    if (repaired === 'lease-lost') return 'lease-lost';
    return repaired === 'succeeded' ? 'completed' : 'pending';
  }
  const done = await completeAuthorizationOperation(handle.crowi, handle.id, handle.token, { kind: 'applied' });
  if (done === 'lease-lost') return 'lease-lost';
  return done === 'succeeded' ? 'completed' : 'pending';
}

/** An operation a repair holds is driven only by its maintenance run; one whose region a repair adopted away, by nothing. */
const ownerMayRun = (operation: AuthorizationOperationDocument, context: DispatchContext | undefined): boolean => {
  const progress = readOperationProgress(operation);
  if (progress.repairRegionAdoptedAway === true) return false;
  return readRepairCorrelation(operation) === null || isRepairContext(context, operation);
};

type BarrierStep = 'applied' | 'pending' | 'lease-lost';

/**
 * A-1a: one claimant's removal barrier. The actor is read from the primary, and one compare-and-set removes the
 * Page from its claims AND its reservation for the Page, advancing the generation even when neither was there; the
 * relation then follows the accepted state. A lost race re-reads and builds the step again from the current claims
 * (keeping every other Page's claims, reservations and the Roles), at most three times per invocation.
 */
async function removeClaimBarrier(handle: OperationHandle, userId: Types.ObjectId, pageId: Types.ObjectId): Promise<BarrierStep> {
  const key = objectIdHex(userId);
  if (handle.progress.claimants?.[key]?.applied === true) return 'applied';
  for (let attempt = 1; attempt <= STEP_ATTEMPTS; attempt++) {
    if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
    const snapshot = await readUserAuthorizationState(handle.crowi, userId);
    const fixed = await advanceOperationProgress(handle, {
      claimants: { ...(handle.progress.claimants ?? {}), [key]: { expectedGeneration: snapshot.generation, applied: false } },
    });
    if (fixed === 'lease-lost') return 'lease-lost';
    const result = await compareAndSetClaims(handle.crowi, { userId, expectedGeneration: snapshot.generation, next: snapshot.claims, removePageId: pageId });
    if (result.kind === 'stale') continue;
    if (result.kind !== 'accepted') return 'pending';
    try {
      await removePageLinkClaim(handle.crowi, { pageId, accepted: result.accepted });
    } catch {
      await reconcileActorRelations(handle.crowi, userId);
    }
    const recorded = await advanceOperationProgress(handle, {
      firstDurableStep: true,
      claimants: {
        ...(handle.progress.claimants ?? {}),
        [key]: { expectedGeneration: snapshot.generation, generation: result.accepted.generation, applied: true },
      },
    });
    return recorded === 'recorded' ? 'applied' : 'lease-lost';
  }
  return 'pending';
}

/** The `page-transition` resumer: a visibility operation is driven here; every other transition kind by the shared resumer. */
export function createVisibilityResumer(options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  const shared = createPageTransitionResumer(options);
  return {
    async inspectDurableIntentEvidence(crowi, operation) {
      return operation.command === VISIBILITY ? visibilityEvidenceInspector(crowi, operation) : shared.inspectDurableIntentEvidence(crowi, operation);
    },
    async resume(crowi, operation, token, context) {
      if (operation.command !== VISIBILITY) return shared.resume(crowi, operation, token, context);
      if (!ownerMayRun(operation, context)) return 'pending';
      const outcome = await executeVisibility(crowi, operation, token, context ?? dispatchContextOf(options.ports ?? createDefaultAuthorizationPorts()), null);
      return outcome === 'before-start-busy' ? 'failed' : outcome;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Link claims (D-4)
// ---------------------------------------------------------------------------------------------

// The link claim's Page write: the whole canonical `grantedUsers` array as one literal `$set`, never an array atomic.
const claimWriter = acquirePageWriteSite('service/page-access/mutation-operations.ts#commitLinkClaimPage');

/** The Page-local state a link claim's Page write is pinned to. */
interface ClaimPageSource {
  generation: number;
  grant: number | null;
  status: string | null;
  creator: Types.ObjectId | null;
  grantedUsers: Types.ObjectId[] | null;
}

const claimSourceOf = (evidence: PageVersionEvidence): ClaimPageSource => ({
  generation: evidence.accessGeneration,
  grant: evidence.grant,
  status: evidence.status,
  creator: evidence.creator,
  grantedUsers: evidence.raw.grantedUsers.present ? [...evidence.raw.grantedUsers.value] : null,
});

/** The listed users with the actor in them: the stored order kept, the actor appended when absent. */
const withActor = (listed: readonly Types.ObjectId[] | null, actorId: Types.ObjectId): Types.ObjectId[] =>
  (listed ?? []).some((id) => id.equals(actorId)) ? [...(listed ?? [])] : [...(listed ?? []), actorId];

/**
 * W-5a: the link claim's one Page write. It pins the Page's grant, status, creator, a real Page, the access
 * generation, the stored-order listed-user array, both transitions null and a seeded content pointer, and writes the
 * whole next array. No marker is placed and the generation does not move.
 */
async function commitLinkClaimPage(
  crowi: Crowi,
  pageId: Types.ObjectId,
  source: ClaimPageSource,
  next: readonly Types.ObjectId[],
): Promise<'matched' | 'missed' | 'unknown'> {
  const filter: Record<string, unknown> = {
    _id: pageId,
    grant: source.grant,
    status: source.status,
    creator: source.creator,
    redirectTo: null,
    grantedUsers: source.grantedUsers === null ? { $exists: false } : [...source.grantedUsers],
    accessPolicyTransition: null,
    historyTransition: null,
    revision: { $type: 'objectId' },
    ...generationClause(source.generation),
  };
  try {
    const written = await guarded('page', () => claimWriter.updateOne(crowi, filter, { $set: { grantedUsers: [...next] } }));
    return written.matchedCount === 1 ? 'matched' : 'missed';
  } catch {
    // The answer was lost (or the driver failed): the caller judges the write from the primary, never from the throw.
    return 'unknown';
  }
}

/**
 * The read a claim answers with, in a fresh actor context: the Page it answers with (the one its write was confirmed
 * on) must allow, and so must the Page as it stands now — a change of visibility that began after the write, or a
 * removal of the actor, is never answered with the confirmed content.
 */
async function claimAnswerAllowed(crowi: Crowi, page: PageDocument, actorId: Types.ObjectId): Promise<boolean> {
  if ((await authorizePageRead(crowi, page, actorId, 'read', { lifecycle: 'any' })) !== 'allow') return false;
  const current = await loadEvidence(crowi, page._id);
  if (!current) return false;
  return (await authorizePageRead(crowi, snapshotOfEvidence(current), actorId, 'read', { lifecycle: 'any' })) === 'allow';
}

/** Whether a Page read from the primary shows the claim's domain change: the same epoch, still claimable, the actor listed. */
async function claimLanded(crowi: Crowi, evidence: PageVersionEvidence, sourceGeneration: number, actorId: Types.ObjectId): Promise<boolean> {
  if (evidence.accessGeneration !== sourceGeneration || !evidence.grantedUsers.some((id) => id.equals(actorId))) return false;
  return (await claimDecisions(crowi, evidence, actorId)).eligibility === 'claim-eligible';
}

/**
 * The Page a claim's write was confirmed on: the source it was pinned to with the array it wrote when the write
 * matched, or the row the primary read back when it did not answer.
 */
type ConfirmedClaimPage = { snapshot: RawPageWriteSnapshot; grantedUsers?: readonly Types.ObjectId[] };

/**
 * Write the claim's Page and confirm it. `confirmed` carries the Page to answer with; `missed` is a lost race the
 * caller may retry from a fresh read; `unknown` is a write whose outcome the primary could not settle.
 */
async function writeAndConfirmClaimPage(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; snapshot: RawPageWriteSnapshot; next: readonly Types.ObjectId[] },
): Promise<{ kind: 'confirmed'; page: ConfirmedClaimPage; matched: boolean } | { kind: 'missed' } | { kind: 'unknown' }> {
  const source = claimSourceOf(input.snapshot.evidence);
  const written = await commitLinkClaimPage(crowi, input.pageId, source, input.next);
  if (written === 'matched') return { kind: 'confirmed', page: { snapshot: input.snapshot, grantedUsers: input.next }, matched: true };
  let after: RawPageWriteSnapshot | null;
  try {
    after = await loadSnapshot(crowi, input.pageId);
    if (after && (await claimLanded(crowi, after.evidence, source.generation, input.actorId))) {
      return { kind: 'confirmed', page: { snapshot: after }, matched: written === 'unknown' };
    }
  } catch {
    return { kind: 'unknown' };
  }
  return { kind: 'missed' };
}

export type ClaimChangeOutcome =
  /** The claim applied (or there was nothing to apply): the caller may read the Page. `granted` is true only when this request added the actor to the Page. */
  | { kind: 'applied'; page: PageDocument; granted: boolean }
  /** The Page is hidden from the actor, or the claim is pending, unconfirmed or refused (capacity included). */
  | { kind: 'not-found' }
  /** The Page is visible to exist but not readable and not claimable. */
  | { kind: 'not-granted' }
  /** As `not-granted`, for a share URL that no longer works: a stale key, or the Page no longer shares by link. */
  | { kind: 'link-unavailable' };

export type ClaimChangeInput =
  | { pageId: Types.ObjectId; actorId: Types.ObjectId; action: 'add'; accessKey: string }
  | {
      pageId: Types.ObjectId;
      actorId: Types.ObjectId;
      action: 'remove';
      /** Who the audit names; the claimant when absent. */
      auditActorId?: Types.ObjectId;
      auditDetail?: ClaimRemovalDetail;
    };

export type ClaimRemovalDetail = 'revoked' | 'link-share-disabled' | 'policy-changed';

/** The eligibility and read decision of a link claim on the current Page, in this request's own fresh context. */
async function claimDecisions(
  crowi: Crowi,
  evidence: PageVersionEvidence,
  actorId: Types.ObjectId,
): Promise<{ read: Awaited<ReturnType<typeof authorizePageRead>>; eligibility: 'claim-eligible' | 'ineligible' }> {
  const service = getPageAuthorizationService(crowi);
  const resolved = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [evidence.pageId] });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  if (resolved.kind !== 'ok') return { read: 'deny-hidden', eligibility: 'ineligible' };
  const read = await service.decide(snapshotOfEvidence(evidence), resolved.context, 'read', { lifecycle: 'any', readEntry: true });
  const eligibility = await service.decidePageLinkClaim(evidence, resolved.context);
  return { read, eligibility };
}

/**
 * The shared-link entry. Eligibility is decided before the read refusal is mapped and before any early allow. With
 * the marker arm off, a legacy forbidden-but-eligible actor is added to the Page alone (Page-only, no operation, no
 * actor state); with it on, the claim is a `claim-change` operation that reserves a slot, writes the Page, promotes
 * the reservation to the actor's claim with its relation, and only then — re-authorized in a fresh context — answers
 * with the Page. A listed actor whose claim is missing is completed the same way (an unchanged Page write).
 */
export async function runClaimChangeOperation(crowi: Crowi, input: ClaimChangeInput, options: MutationOperationOptions = {}): Promise<ClaimChangeOutcome> {
  const ports = options.ports ?? createDefaultAuthorizationPorts();
  const afterLatch = detachAfterLatch(options.followUpWaitMs ?? FOLLOW_UP_WAIT_MS);
  if (input.action === 'remove') return runClaimRemove(crowi, input, ports, afterLatch);
  const snapshot = await loadSnapshot(crowi, input.pageId);
  if (!snapshot) return { kind: 'not-found' };
  const evidence = snapshot.evidence;
  // W-3b: a Page whose seed has not landed is never claimed, nor passed through; the request is the generic not-found.
  if (!isSeededPointer(evidence.raw.revision.present ? evidence.raw.revision.value : undefined)) return { kind: 'not-found' };
  const decided = await claimDecisions(crowi, evidence, input.actorId);
  // The key is checked once, before any branch that adds the actor: without it this request holds no claim eligibility.
  const { verifyPageLinkShareKey } = await import('./link-share');
  const keyed = await verifyPageLinkShareKey(crowi, input.pageId, input.accessKey);
  const decisions = keyed ? decided : { ...decided, eligibility: 'ineligible' as const };
  const markerArm = getActivationSnapshot(crowi).arms['page-marker-producers'];
  const listed = evidence.grantedUsers.some((id) => id.equals(input.actorId));
  // Why a caller who knows the Page is refused: only a stale key or a Page without a link share is told apart.
  const refusal = async (): Promise<ClaimChangeOutcome> => {
    if (listed) return { kind: 'not-granted' };
    if (!keyed) return { kind: 'link-unavailable' };
    if (readRequestAuthority(crowi).mode === 'legacy') {
      return evidence.grant === GRANT_RESTRICTED ? { kind: 'not-granted' } : { kind: 'link-unavailable' };
    }
    const { sharesByLink } = await import('./link-share');
    return (await sharesByLink(crowi, input.pageId)) === false ? { kind: 'link-unavailable' } : { kind: 'not-granted' };
  };

  if (!markerArm) {
    if (decisions.read === 'allow') return { kind: 'applied', page: await responsePageOf(crowi, snapshot), granted: false };
    if (decisions.read !== 'deny-forbidden') return { kind: 'not-found' };
    if (listed) return { kind: 'not-granted' };
    if (decisions.eligibility !== 'claim-eligible') return refusal();
    // F-1: the read that needs no write is answered above even while frozen; a new legacy claim is not.
    assertLegacyAuthorizationWritable(crowi, { kind: 'claim-add' });
    return addToPageOnly(crowi, input.pageId, input.actorId);
  }

  const claim = await readPageLinkClaimSlotPrimary(crowi, { userId: input.actorId, pageId: input.pageId });
  const needsClaim = decisions.eligibility === 'claim-eligible' && !claim.claimed;
  if (!needsClaim) {
    if (decisions.read === 'allow') return { kind: 'applied', page: await responsePageOf(crowi, snapshot), granted: false };
    return decisions.read === 'deny-forbidden' ? refusal() : { kind: 'not-found' };
  }
  // A reader who reaches the Page some other way and is not listed is left as is; a listed one missing its claim is
  // completed (an unchanged Page write and the promotion), and a refused one is a new claim.
  if (decisions.read === 'allow' && !listed) return { kind: 'applied', page: await responsePageOf(crowi, snapshot), granted: false };
  // F-1: before a reservation or an operation is begun or resent.
  assertLegacyAuthorizationWritable(crowi, { kind: 'claim-add' });
  return runClaimAdd(crowi, { ...input, keyedGeneration: evidence.accessGeneration }, ports, afterLatch);
}

async function addToPageOnly(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<ClaimChangeOutcome> {
  for (let attempt = 1; attempt <= STEP_ATTEMPTS; attempt++) {
    const snapshot = await loadSnapshot(crowi, pageId);
    if (!snapshot) return { kind: 'not-found' };
    const decisions = await claimDecisions(crowi, snapshot.evidence, actorId);
    if (decisions.read === 'allow') return { kind: 'applied', page: await responsePageOf(crowi, snapshot), granted: false };
    if (decisions.read !== 'deny-forbidden') return { kind: 'not-found' };
    if (decisions.eligibility !== 'claim-eligible') return { kind: 'not-granted' };
    const next = withActor(claimSourceOf(snapshot.evidence).grantedUsers, actorId);
    const written = await writeAndConfirmClaimPage(crowi, { pageId, actorId, snapshot, next });
    if (written.kind === 'unknown') return { kind: 'not-found' };
    if (written.kind === 'missed') continue;
    // Re-authorized on the Page as confirmed: the fixed source with the literal next array, or the row read back.
    const page = await responsePageOf(crowi, written.page.snapshot, { grantedUsers: written.page.grantedUsers });
    return (await claimAnswerAllowed(crowi, page, actorId)) ? { kind: 'applied', page, granted: written.matched } : { kind: 'not-found' };
  }
  return { kind: 'not-found' };
}

/** The fixed parts of a claim operation, read back from its stored intent. */
interface ClaimIntent {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  action: 'add' | 'remove';
  reservationId: Types.ObjectId;
  sourceGeneration: number;
}

function readClaimIntent(operation: Pick<AuthorizationOperationDocument, 'intent' | 'command'>): ClaimIntent | null {
  if ((operation.command !== CLAIM_ADD && operation.command !== CLAIM_REMOVE) || !isRecord(operation.intent)) return null;
  const intent = operation.intent;
  if (typeof intent.pageId !== 'string' || !isObjectId(intent.actorId) || !isRecord(intent.input)) return null;
  const action = intent.input.action;
  if (action !== 'add' && action !== 'remove') return null;
  if (!isObjectId(intent.reservationId) || typeof intent.sourceGeneration !== 'number') return null;
  return {
    pageId: new Types.ObjectId(intent.pageId),
    actorId: intent.actorId,
    action,
    reservationId: intent.reservationId,
    sourceGeneration: intent.sourceGeneration,
  };
}

async function runClaimAdd(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; keyedGeneration: number },
  ports: AuthorizationOperationPorts,
  afterLatch: AfterLatch,
): Promise<ClaimChangeOutcome> {
  const selection = await selectOperation(crowi, {
    kind: 'claim-change',
    actorId: input.actorId,
    pageId: input.pageId,
    family: CLAIM_FAMILY,
    command: CLAIM_ADD,
    input: { action: 'add' },
    buildIntent: async () => {
      // A new claim is decided on the Page as it stands: seeded, and claimable by this actor.
      const evidence = await loadEvidence(crowi, input.pageId);
      if (!evidence || !isSeededPointer(evidence.raw.revision.present ? evidence.raw.revision.value : undefined))
        return { kind: 'refused', outcome: 'not-found' };
      // The key was checked against the Page at this generation; a Page that moved on since (another policy, a rotated
      // or retired share) is not claimed on the strength of that check.
      if (evidence.accessGeneration !== input.keyedGeneration) return { kind: 'refused', outcome: 'not-found' };
      if ((await claimDecisions(crowi, evidence, input.actorId)).eligibility !== 'claim-eligible') return { kind: 'refused', outcome: 'not-found' };
      return { kind: 'intent', intent: claimIntentOf(input.pageId, input.actorId, 'add', evidence.accessGeneration) };
    },
    latchEvidence: (operation) => claimLatchEvidence(crowi, operation),
  });
  if (selection.kind !== 'acquired') return { kind: 'not-found' };
  const { operation, token, permit } = selection.acquired;
  const sink: ClaimSink = {};
  await executeClaim(crowi, operation, token, dispatchContextOf(ports), permit, { sink, afterLatch });
  return claimResponse(crowi, operation, sink);
}

/**
 * E-1 for a claim whose Page write may have landed without its latch being saved: once its reservation was taken,
 * a Page at the claim's epoch that lists the actor and is still claimable is past the latch boundary, and the
 * request is not absorbed into the earlier attempt. A primary that cannot be read settles nothing.
 */
async function claimLatchEvidence(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<LatchEvidence> {
  const intent = readClaimIntent(operation);
  if (!intent || intent.action !== 'add' || readOperationProgress(operation).reservationAccepted !== true) return 'not-latched';
  try {
    const evidence = await loadEvidence(crowi, intent.pageId);
    return evidence && (await claimLanded(crowi, evidence, intent.sourceGeneration, intent.actorId)) ? 'latched' : 'not-latched';
  } catch {
    return 'unknown';
  }
}

/** What an HTTP run keeps for its answer: the Page its claim write was confirmed on, and the progress this run recorded. */
interface ClaimSink {
  confirmed?: ConfirmedClaimPage;
  pageAdded?: boolean;
  actorDone?: boolean;
  superseded?: boolean;
}

const claimIntentOf = (
  pageId: Types.ObjectId,
  actorId: Types.ObjectId,
  action: 'add' | 'remove',
  sourceGeneration: number,
  removal: { auditActorId?: Types.ObjectId; auditDetail?: ClaimRemovalDetail } = {},
) => ({
  pageId: objectIdHex(pageId),
  input: { action },
  actorId,
  reservationId: new Types.ObjectId(),
  sourceGeneration,
  audit: {
    at: new Date().toISOString(),
    actorId: objectIdHex(removal.auditActorId ?? actorId),
    kind: action === 'add' ? 'link-claim.add' : 'link-claim.remove',
    target: action === 'add' ? { pageId: objectIdHex(pageId) } : { pageId: objectIdHex(pageId), userId: objectIdHex(actorId) },
    outcome: 'succeeded',
    ...(action === 'remove' ? { detail: removal.auditDetail ?? 'revoked' } : {}),
  },
  invalidation: { kind: 'actor', userId: objectIdHex(actorId) },
});

/**
 * D-6: a claim answers 200 only once the Page is confirmed, the actor and its relation hold the claim, and a read in
 * a fresh actor context allows. The Page answered is the one the write was confirmed on, never a later read.
 */
async function claimResponse(crowi: Crowi, operation: AuthorizationOperationDocument, sink: ClaimSink): Promise<ClaimChangeOutcome> {
  const intent = readClaimIntent(operation);
  if (!intent || !sink.confirmed || sink.actorDone !== true || sink.superseded === true) return { kind: 'not-found' };
  const page = await responsePageOf(crowi, sink.confirmed.snapshot, { grantedUsers: sink.confirmed.grantedUsers });
  return (await claimAnswerAllowed(crowi, page, intent.actorId)) ? { kind: 'applied', page, granted: sink.pageAdded === true } : { kind: 'not-found' };
}

const claimEvidenceInspector: DurableIntentEvidenceInspector = async (_crowi, operation) => {
  const progress = readOperationProgress(operation);
  if (progress.claimActorDone === true) return { kind: 'applied-current' };
  if (progress.reservationAccepted === true || progress.domainApplied === true) return { kind: 'prepared-only' };
  return { kind: 'absent' };
};

const failClaim = (handle: OperationHandle, permit: FreshStartPermit | null, code: string): Promise<ResumeOutcome> =>
  failOperation(handle, permit, code, claimEvidenceInspector);

/**
 * Drive one claim operation from its progress (D-4a). Add: reserve a slot on the Page's fixed generation, write the
 * Page, latch, promote the reservation to the claim and its relation, then the obligations. Remove: the removal
 * barrier on the actor alone, its relation, then the obligations. A claim whose Page moved to another generation
 * before its Page write is superseded: its reservation is retired and it never writes the Page.
 */
async function executeClaim(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext,
  permit: FreshStartPermit | null,
  http?: { sink: ClaimSink; afterLatch: AfterLatch },
): Promise<ResumeOutcome> {
  const sink = http?.sink;
  const handle = createOperationHandle(crowi, operation, token);
  const finish = () => (http?.afterLatch ?? awaitAfterLatch)(crowi, () => finishClaimObligations(handle, context));
  const intent = readClaimIntent(operation);
  const common = parseCommonIntent(operation.intent);
  if (!intent || !common.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(crowi, operation, token, 'claim-intent-invalid');
    return failed === 'failed' ? 'failed' : 'lease-lost';
  }
  const slot = { userId: intent.actorId, pageId: intent.pageId, reservationId: intent.reservationId, sourceGeneration: intent.sourceGeneration };

  if (intent.action === 'remove') {
    if (handle.progress.claimActorDone !== true) {
      const barrier = await removeClaimBarrier(handle, intent.actorId, intent.pageId);
      if (barrier !== 'applied') return barrier;
      if ((await advanceOperationProgress(handle, { domainApplied: true, claimActorDone: true })) === 'lease-lost') return 'lease-lost';
      if (sink) sink.actorDone = true;
    }
    return finish();
  }

  // 1. The reservation.
  if (handle.progress.reservationAccepted !== true) {
    let reserved = false;
    for (let attempt = 1; attempt <= STEP_ATTEMPTS && !reserved; attempt++) {
      if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
      const actor = await readUserAuthorizationState(crowi, intent.actorId);
      const evidence = await loadEvidence(crowi, intent.pageId);
      if (!evidence || evidence.accessGeneration !== intent.sourceGeneration) return failClaim(handle, permit, 'superseded');
      const decisions = await claimDecisions(crowi, evidence, intent.actorId);
      if (decisions.eligibility !== 'claim-eligible') return failClaim(handle, permit, 'ineligible');
      const result = await reservePageLinkClaimSlot(crowi, { ...slot, expectedGeneration: actor.generation });
      if (permit) consumeFreshStartPermit(permit);
      if (result.kind === 'cap') return failClaim(handle, null, 'claim-cap');
      if (result.kind === 'superseded') return 'pending';
      if (result.kind === 'stale') continue;
      const recorded = await advanceOperationProgress(handle, {
        firstDurableStep: true,
        reservationAccepted: true,
        reservation: { pageId: objectIdHex(intent.pageId), reservationId: objectIdHex(result.reservationId), sourceGeneration: intent.sourceGeneration },
      });
      if (recorded === 'lease-lost') return 'lease-lost';
      reserved = true;
    }
    if (!reserved) return 'pending';
  }
  const held = handle.progress.reservation;
  const reservation = { ...slot, reservationId: held ? new Types.ObjectId(held.reservationId) : intent.reservationId };

  // 2. The Page write, confirmed from the primary, and the latch.
  if (handle.progress.domainApplied !== true) {
    let confirmed = false;
    for (let attempt = 1; attempt <= STEP_ATTEMPTS && !confirmed; attempt++) {
      if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
      const snapshot = await loadSnapshot(crowi, intent.pageId);
      const evidence = snapshot?.evidence;
      if (!snapshot || !evidence || evidence.accessGeneration !== intent.sourceGeneration) return retireSupersededClaim(handle, reservation);
      const decisions = await claimDecisions(crowi, evidence, intent.actorId);
      if (decisions.eligibility !== 'claim-eligible') return retireSupersededClaim(handle, reservation);
      const source = claimSourceOf(evidence);
      const listedBefore = (source.grantedUsers ?? []).some((id) => id.equals(intent.actorId));
      const next = withActor(source.grantedUsers, intent.actorId);
      const written = await writeAndConfirmClaimPage(crowi, { pageId: intent.pageId, actorId: intent.actorId, snapshot, next });
      if (written.kind === 'unknown') return 'pending';
      if (written.kind === 'missed') continue;
      const pageAdded = written.matched && !listedBefore;
      const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, domainApplied: true, pageAdded });
      if (recorded === 'lease-lost') return 'lease-lost';
      if (sink) {
        sink.confirmed = written.page;
        sink.pageAdded = pageAdded;
      }
      confirmed = true;
    }
    if (!confirmed) return 'pending';
  }

  // 3. The promotion of the reservation to the claim, and the relation.
  if (handle.progress.claimActorDone !== true) {
    let done = false;
    for (let attempt = 1; attempt <= STEP_ATTEMPTS && !done; attempt++) {
      if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
      const standing = await readPageLinkClaimSlotPrimary(crowi, { userId: intent.actorId, pageId: intent.pageId });
      const same =
        standing.reservation !== null &&
        standing.reservation.reservationId.equals(reservation.reservationId) &&
        standing.reservation.sourceGeneration === reservation.sourceGeneration;
      if (!same) {
        // No reservation of ours: never assume the claim is ours; converge the relations on the current state instead.
        await reconcileActorRelations(crowi, intent.actorId);
        const recorded = await advanceOperationProgress(handle, { claimActorDone: true, claimSuperseded: !standing.claimed });
        if (recorded === 'lease-lost') return 'lease-lost';
        if (sink) {
          sink.actorDone = true;
          sink.superseded = !standing.claimed;
        }
        done = true;
        break;
      }
      const promoted = await promotePageLinkClaimSlot(crowi, { ...reservation, expectedGeneration: standing.generation });
      if (promoted.kind === 'stale') continue;
      if (promoted.kind === 'superseded') continue;
      try {
        await addPageLinkClaim(crowi, { pageId: intent.pageId, accepted: promoted.accepted });
      } catch {
        await reconcileActorRelations(crowi, intent.actorId);
      }
      const recorded = await advanceOperationProgress(handle, { claimActorDone: true });
      if (recorded === 'lease-lost') return 'lease-lost';
      if (sink) sink.actorDone = true;
      done = true;
    }
    if (!done) return 'pending';
  }
  return finish();
}

/** A claim whose Page moved on before its Page write: retire its reservation and end it, never writing the Page. */
async function retireSupersededClaim(
  handle: OperationHandle,
  reservation: { userId: Types.ObjectId; pageId: Types.ObjectId; reservationId: Types.ObjectId; sourceGeneration: number },
): Promise<ResumeOutcome> {
  for (let attempt = 1; attempt <= STEP_ATTEMPTS; attempt++) {
    const standing = await readPageLinkClaimSlotPrimary(handle.crowi, { userId: reservation.userId, pageId: reservation.pageId });
    if (!standing.reservation || !standing.reservation.reservationId.equals(reservation.reservationId)) break;
    const discarded = await discardPageLinkClaimSlot(handle.crowi, { ...reservation, expectedGeneration: standing.generation });
    if (discarded.kind !== 'stale') break;
  }
  await reconcileActorRelations(handle.crowi, reservation.userId);
  const recorded = await advanceOperationProgress(handle, { claimActorDone: true, claimSuperseded: true });
  if (recorded === 'lease-lost') return 'lease-lost';
  return failClaim(handle, null, 'superseded');
}

async function finishClaimObligations(handle: OperationHandle, context: DispatchContext): Promise<ResumeOutcome> {
  const invalidation = await runInvalidationObligation(handle, context);
  if (invalidation === 'lease-lost') return 'lease-lost';
  return finishWithObligations(handle, context, invalidation);
}

async function runClaimRemove(
  crowi: Crowi,
  input: Extract<ClaimChangeInput, { action: 'remove' }>,
  ports: AuthorizationOperationPorts,
  afterLatch: AfterLatch,
): Promise<ClaimChangeOutcome> {
  const selection = await selectOperation(crowi, {
    kind: 'claim-change',
    actorId: input.actorId,
    pageId: input.pageId,
    family: CLAIM_FAMILY,
    command: CLAIM_REMOVE,
    input: { action: 'remove' },
    buildIntent: async () => {
      const evidence = await loadEvidence(crowi, input.pageId);
      return { kind: 'intent', intent: claimIntentOf(input.pageId, input.actorId, 'remove', evidence ? evidence.accessGeneration : 0, input) };
    },
    latchEvidence: (operation) => claimLatchEvidence(crowi, operation),
  });
  if (selection.kind !== 'acquired') return { kind: 'not-found' };
  const { operation, token, permit } = selection.acquired;
  const sink: ClaimSink = {};
  await executeClaim(crowi, operation, token, dispatchContextOf(ports), permit, { sink, afterLatch });
  if (sink.actorDone !== true) return { kind: 'not-found' };
  const snapshot = await loadSnapshot(crowi, input.pageId);
  return snapshot ? { kind: 'applied', page: await responsePageOf(crowi, snapshot), granted: false } : { kind: 'not-found' };
}

/**
 * D-9: what closing a link claim as unproven converges, without deciding whether its Page write landed. A reservation
 * it still holds on the actor is discarded (never promoted), and the actor's relation rows follow the current
 * canonical state. Nothing on the Page is written.
 */
export async function convergeClosedClaimOperation(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<'done' | 'not-claim'> {
  const intent = readClaimIntent(operation);
  if (!intent) return 'not-claim';
  const held = readOperationProgress(operation).reservation;
  const reservationId = held && isObjectId(held.reservationId) ? held.reservationId : held ? new Types.ObjectId(held.reservationId) : intent.reservationId;
  const slot = { userId: intent.actorId, pageId: intent.pageId, reservationId, sourceGeneration: intent.sourceGeneration };
  for (let attempt = 1; attempt <= STEP_ATTEMPTS; attempt++) {
    const standing = await readPageLinkClaimSlotPrimary(crowi, { userId: intent.actorId, pageId: intent.pageId });
    if (!standing.reservation || !standing.reservation.reservationId.equals(reservationId)) break;
    const discarded = await discardPageLinkClaimSlot(crowi, { ...slot, expectedGeneration: standing.generation });
    if (discarded.kind !== 'stale') break;
  }
  await reconcileActorRelations(crowi, intent.actorId);
  return 'done';
}

/** The `claim-change` resumer the dispatcher and the sweep share: it continues an accepted claim from its progress. */
export function createClaimChangeResumer(options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: claimEvidenceInspector,
    async resume(crowi, operation, token, context) {
      if (!ownerMayRun(operation, context)) return 'pending';
      return executeClaim(crowi, operation, token, context ?? dispatchContextOf(options.ports ?? createDefaultAuthorizationPorts()), null);
    },
  };
}
