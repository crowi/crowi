/**
 * A user always manages `/user/<username>` and everything below it. This module names that range and its owner, and
 * brings the stored policies up to it: the home gets a "follows the default" policy (or, under an ancestor anchor, that
 * anchor's bindings with the owner added) and every anchor below that lacks the owner's `manage` gets it.
 */
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded, isObjectId, isRecord, SnapshotIntegrityError, sha256Hex } from 'src/models/authorization-model-support';
import { listPendingPathPrefixOperations, readAuthorizationOperationByIdentity, readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { createLogger } from 'src/util/logger';
import {
  loadRawPageVersionEvidence,
  loadRawPageVersionEvidenceMany,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from '../page-authorization-evaluator';
import { runUserHomePolicyEdit } from './anchor-ops';
import { nestedAnchors, readOwnAnchorPolicy, resolveNearestAnchor, scanRegion } from './anchor-resolver';
import {
  beginAuthorizationOperation,
  createDefaultAuthorizationPorts,
  type DispatchContext,
  isHeldForPerson,
  readOperationProgress,
  reclaimAuthorizationOperation,
} from './authorization-operations';
import { followsDefaultOwnerOf, isFollowsDefaultHead, readEffectiveBindings } from './default-overlay';
import { USER_HOME_COMMAND } from './pointer-commands';
import {
  beginPointerOperation,
  findOverlappingPendingTopology,
  pointerTargetDigest,
  reconcilePointerOperation,
  USER_HOME_AUTHORIZATION,
} from './pointer-operation';
import type { UnvalidatedBinding } from './policy-bindings';

const PENDING_SCAN = 1_000;
const STATUS_USER_DELETED = 4;

const logger = () => createLogger('crowi:authorization:user-home');

/** The username whose user page range `path` lies in (`/user/<name>` or below), or `null`. Case matters. */
export function userHomeNameOf(path: string): string | null {
  return /^\/user\/([^/]+)(?:\/|$)/.exec(path)?.[1] ?? null;
}

/** Whether `path` is the user page itself, not merely within its range. */
export const isUserHomePagePath = (path: string): boolean => /^\/user\/[^/]+$/.test(path);

async function readUserRow(crowi: Crowi, filter: Record<string, unknown>): Promise<{ _id: Types.ObjectId; status?: number; createdAt?: unknown } | null> {
  return guarded('user', () =>
    crowi
      .model('User')
      .findOne(filter as never)
      .select('_id status createdAt')
      .read('primary')
      .lean<{ _id: Types.ObjectId; status?: number; createdAt?: unknown } | null>()
      .exec(),
  );
}

/** The user page of `name` as the primary stores it, whatever its state. */
export async function readHomeRow(crowi: Crowi, name: string): Promise<Record<string, unknown> | null> {
  return guarded('page', () => crowi.model('Page').collection.findOne({ path: `/user/${name}` }, { readPreference: 'primary' })) as Promise<Record<
    string,
    unknown
  > | null>;
}

/**
 * The owner of the range `path` lies in: the user with that username who is not deleted (a suspended one still owns it).
 * Nobody owns it when the user page follows the default for another user, or when it does not and was created by a user
 * since deleted: a later account under the same username must not inherit those pages.
 */
export async function resolveUserHomeOwner(crowi: Crowi, path: string): Promise<Types.ObjectId | null> {
  const name = userHomeNameOf(path);
  if (!name) return null;
  const user = await readUserRow(crowi, { username: name, status: { $ne: STATUS_USER_DELETED } });
  if (!user) return null;
  const home = await readHomeRow(crowi, name);
  if (!home) return user._id;

  let head: PolicySnapshotHead | null = null;
  if (isObjectId(home.effectiveAccessPolicyId)) {
    try {
      head = await readCurrentPolicy(crowi, home.effectiveAccessPolicyId);
    } catch (err) {
      if (!(err instanceof SnapshotIntegrityError)) throw err;
    }
  }
  if (head && isFollowsDefaultHead(head)) return followsDefaultOwnerOf(head) === objectIdHex(user._id) ? user._id : null;
  if (isObjectId(home.creator)) {
    const creator = await readUserRow(crowi, { _id: home.creator });
    if (!creator || creator.status === STATUS_USER_DELETED) return null;
  }
  return user._id;
}

/** Whether the Page holds no policy of its own and inherits, from within `path`'s range, one that gives the owner `manage`. */
async function ownerManagesInherited(crowi: Crowi, pageId: Types.ObjectId, path: string, policyId: Types.ObjectId, ownerId: Types.ObjectId): Promise<boolean> {
  const followed = await readCurrentPolicy(crowi, policyId);
  if (!followed?.anchorPageId || followed.anchorPageId.equals(pageId)) return false;
  const ownerHex = objectIdHex(ownerId);
  // Names its owner by user id, and is anchored on their user page.
  if (isFollowsDefaultHead(followed)) return followsDefaultOwnerOf(followed) === ownerHex;
  const anchor = await loadRawPageVersionEvidence(crowi, followed.anchorPageId);
  if (!anchor || userHomeNameOf(anchor.path) !== userHomeNameOf(path)) return false;
  return hasOwnerManage(await readCurrentPolicyGrants(crowi, followed), ownerHex);
}

/**
 * Whether a Page about to hold individual permissions is a previous owner's: a deleted user's username is free again, so
 * without a user page to tell, what cannot change later says whether the current owner may be given it: who created the
 * Page, when, and what the nearest individual permissions above it in the range already decided. `path` is where the Page
 * is (or is being moved to), `ownHead` the individual policy it holds now.
 */
export async function isPreviousOwnersPage(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; path: string; ownHead: PolicySnapshotHead | null; ownerId: Types.ObjectId },
): Promise<boolean> {
  const { pageId, path, ownHead, ownerId } = input;
  if (ownHead && isFollowsDefaultHead(ownHead)) return false;
  const page = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.findOne({ _id: pageId }, { projection: { creator: 1, createdAt: 1, effectiveAccessPolicyId: 1 }, readPreference: 'primary' }),
  )) as { creator?: unknown; createdAt?: unknown; effectiveAccessPolicyId?: unknown } | null;
  if (!page) return true;
  // What the owner already manages through an inherited policy is not taken away, whoever created the Page.
  if (isObjectId(page.effectiveAccessPolicyId) && (await ownerManagesInherited(crowi, pageId, path, page.effectiveAccessPolicyId, ownerId))) return false;
  if (!isObjectId(page.creator)) return true;
  if (page.creator.equals(ownerId)) return false;

  const creator = await readUserRow(crowi, { _id: page.creator });
  if (!creator || creator.status === STATUS_USER_DELETED) return true;
  const owner = await readUserRow(crowi, { _id: ownerId });
  if (page.createdAt instanceof Date && owner?.createdAt instanceof Date && page.createdAt < owner.createdAt) return true;

  const ownerHex = objectIdHex(ownerId);
  if (ownHead) {
    const stored = await readCurrentPolicyGrants(crowi, ownHead);
    const others = [...new Set(stored.filter((b) => b.principalType === 'user' && b.principalId !== ownerHex).map((b) => b.principalId))];
    const remaining = await guarded('user', () =>
      crowi
        .model('User')
        .countDocuments({ _id: { $in: others }, status: { $ne: STATUS_USER_DELETED } } as never)
        .read('primary')
        .exec(),
    );
    if (remaining < others.length) return true;
  }

  const resolved = await resolveNearestAnchor(crowi, path, { ignoreAnchorPageIds: [objectIdHex(pageId)] });
  if (resolved.kind !== 'ok') return true;
  const above = resolved.anchor;
  if (above.kind === 'root' || userHomeNameOf(above.anchorPath ?? '') !== userHomeNameOf(path) || isFollowsDefaultHead(above.policy)) return false;
  return !hasOwnerManage(await readCurrentPolicyGrants(crowi, above.policy), ownerHex);
}

/** `bindings` with the owner bound to `manage`: a lower entry of theirs is replaced, a missing one appended. */
export function withOwnerBinding<T extends UnvalidatedBinding>(bindings: readonly T[], ownerHex: string): (T | UnvalidatedBinding)[] {
  const isOwner = (b: UnvalidatedBinding) => b.principalType === 'user' && b.principalId === ownerHex;
  if (bindings.some(isOwner)) return bindings.map((b) => (isOwner(b) ? { ...b, level: 'manage' } : b));
  return [...bindings, { principalType: 'user', principalId: ownerHex, level: 'manage' }];
}

const hasOwnerManage = (bindings: readonly UnvalidatedBinding[], ownerHex: string): boolean =>
  bindings.some((b) => b.principalType === 'user' && b.principalId === ownerHex && b.level === 'manage');

/**
 * `heldBack` counts the Pages left without the owner because they are a previous owner's. `operation-failed` (also an
 * operation flagged for a person) and `unusable` (a stored row that cannot be read) stay as they are however often the
 * call is repeated.
 */
export type EnsureUserHomeResult =
  | { state: 'done'; heldBack?: number }
  | { state: 'pending'; code: 'gate-busy' | 'search-failed' | 'obligation-pending' | 'operation-failed' | 'unusable' };

type PendingCode = Extract<EnsureUserHomeResult, { state: 'pending' }>['code'];

/** Outcomes that stay as they are however often the call is repeated. */
export const isSettledUserHomeCode = (code: string): boolean => code === 'operation-failed' || code === 'unusable';

const DONE: EnsureUserHomeResult = { state: 'done' };
const HELD_BACK: EnsureUserHomeResult = { state: 'done', heldBack: 1 };
const pending = (code: PendingCode): EnsureUserHomeResult => ({ state: 'pending', code });

const failureCodeOf = (result: unknown): unknown => (isRecord(result) && isRecord(result.failure) ? result.failure.code : null);

/** An install that gave up on its region: what was in the way can be gone by the next call. */
const gaveUpOnRegion = (result: unknown): boolean => failureCodeOf(result) === 'region-busy' || failureCodeOf(result) === 'region-unusable';

/** A failure caused by someone else's concurrent change is retried: the head it was judged on has moved. */
function codeOfFailure(result: unknown): EnsureUserHomeResult {
  switch (failureCodeOf(result)) {
    case 'policy-revision-stale':
      return pending('obligation-pending');
    case 'region-busy':
      return pending('gate-busy');
    case 'region-unusable':
      return pending('unusable');
    default:
      return pending('operation-failed');
  }
}

const newOwner = (): string => `user-home:${objectIdHex(new Types.ObjectId())}`;

const context = (): DispatchContext => ({ ports: createDefaultAuthorizationPorts(), portNotRegistered: () => undefined });

async function codeOfPending(crowi: Crowi, operationId: Types.ObjectId): Promise<EnsureUserHomeResult> {
  const operation = await readAuthorizationOperationPrimary(crowi, operationId);
  if (operation?.state === 'failed') return codeOfFailure(operation.result);
  if (operation && isHeldForPerson(operation)) return pending('operation-failed');
  const holder = (await readPointerOperationGate(crowi)).operationId;
  if (holder && !holder.equals(operationId)) return pending('gate-busy');
  return pending(operation && isRecord(readOperationProgress(operation).strictFailure) ? 'search-failed' : 'obligation-pending');
}

/** Take over this page's own unfinished install, so a failed or interrupted one is finished rather than repeated. */
async function resumePendingInstall(crowi: Crowi, path: string): Promise<EnsureUserHomeResult | null> {
  for (const candidate of await listPendingPathPrefixOperations(crowi, { limit: PENDING_SCAN })) {
    if (!candidate.prefixes.includes(path)) continue;
    const operation = await readAuthorizationOperationPrimary(crowi, candidate.id);
    if (!operation || operation.command !== USER_HOME_COMMAND || operation.state !== 'pending') continue;
    if (isHeldForPerson(operation)) return codeOfPending(crowi, operation._id);
    const reclaimed = await reclaimAuthorizationOperation(crowi, operation._id, newOwner());
    // Still leased (running now, or ended moments ago): a later call takes it over once the lease lapses.
    if (reclaimed.kind !== 'ok') return codeOfPending(crowi, operation._id);
    const executed = await reconcilePointerOperation(crowi, reclaimed.operation, reclaimed.token, context());
    if (executed.outcome !== 'completed') return codeOfPending(crowi, operation._id);
  }
  return null;
}

/** Waiting clears the marker of an operation that is still running; any other marker stays. */
async function codeOfMarker(crowi: Crowi, operationId: unknown): Promise<'gate-busy' | 'unusable'> {
  if (!isObjectId(operationId)) return 'unusable';
  const holder = await readAuthorizationOperationPrimary(crowi, operationId);
  return holder?.state === 'pending' && !isHeldForPerson(holder) ? 'gate-busy' : 'unusable';
}

async function codeOfHistoryTransition(crowi: Crowi, operationId: unknown): Promise<'gate-busy' | 'unusable'> {
  // The row is only known to hold an object here: casting anything else throws, with the gate still held.
  if (typeof operationId !== 'string' || !operationId) return 'unusable';
  const operation = await guarded('page', () =>
    crowi.model('PageHistoryOperation').findOne({ operationId }).select('result').read('primary').lean<{ result?: unknown } | null>().exec(),
  );
  return operation && operation.result === null ? 'gate-busy' : 'unusable';
}

/**
 * What the marker or history move a Page carries means for an operation that has to mark it: `gate-busy` when it
 * finishes by itself, `unusable` when it does not, `null` when the Page carries neither.
 */
export async function transitionBlockerOf(
  crowi: Crowi,
  evidence: Pick<PageVersionEvidence, 'accessPolicyTransition' | 'historyTransition'>,
): Promise<'gate-busy' | 'unusable' | null> {
  if (evidence.accessPolicyTransition) return codeOfMarker(crowi, evidence.accessPolicyTransition.operationId);
  return evidence.historyTransition ? codeOfHistoryTransition(crowi, evidence.historyTransition.operationId) : null;
}

/**
 * Why the region of a user page cannot be marked now, or `null`. Asked before an install exists, so that one blocked
 * from the start never takes the gate. A prepared creation is a member the install fences, not a reason.
 */
async function findRegionBlocker(crowi: Crowi, path: string, rootPageId: Types.ObjectId): Promise<'gate-busy' | 'unusable' | null> {
  const nested = await nestedAnchors(crowi, path, rootPageId);
  let busy = false;
  let after: Types.ObjectId | null = null;
  do {
    const batch: Awaited<ReturnType<typeof scanRegion>> = await scanRegion(crowi, {
      rootPath: path,
      rootPageId,
      excludeNestedAnchors: true,
      nestedAnchors: nested,
      after,
    });
    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      batch.members.filter((member) => member.kind === 'page').map((member) => member._id),
    );
    for (const entry of entries.values()) {
      if (entry.kind === 'malformed') return 'unusable';
      if (entry.kind === 'missing' || entry.evidence.redirectTo !== null) continue;
      if (!entry.evidence.effectiveAccessPolicyId) return 'unusable';
      const code = await transitionBlockerOf(crowi, entry.evidence);
      if (code === 'unusable') return code;
      busy ||= code !== null;
    }
    after = batch.next;
  } while (after);
  return busy ? 'gate-busy' : null;
}

/** Install the home's own policy, moving every Page below that follows the same source. */
async function installHomePolicy(crowi: Crowi, page: PageVersionEvidence, ownerId: Types.ObjectId): Promise<EnsureUserHomeResult> {
  if (!page.effectiveAccessPolicyId) return pending('unusable');
  const source = await readCurrentPolicy(crowi, page.effectiveAccessPolicyId);
  const resolved = await resolveNearestAnchor(crowi, page.path, { ignoreAnchorPageIds: [objectIdHex(page.pageId)] });
  if (!source?.headRevision || resolved.kind !== 'ok') return pending('unusable');

  const ownerHex = objectIdHex(ownerId);
  const root = resolved.anchor.kind === 'root' ? resolved.anchor.policy : null;
  const bindings: UnvalidatedBinding[] = root
    ? [{ principalType: 'user', principalId: ownerHex, level: 'manage' }]
    : withOwnerBinding(
        (await readCurrentPolicyGrants(crowi, resolved.anchor.policy)).map((b) => ({ ...b })),
        ownerHex,
      );

  const blocker = await findRegionBlocker(crowi, page.path, page.pageId);
  if (blocker) return pending(blocker);

  const retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: page.pageId });
  const policyId = retained?._id ?? new Types.ObjectId();
  const mode = 'install';
  const sourceState = [objectIdHex(page.pageId), source.headRevision, page.accessGeneration];
  // Each identity names its own operation, so each gets its own policy revision: the snapshot of a revision belongs to
  // the operation that wrote it.
  const request = (identity: string): Parameters<typeof beginAuthorizationOperation>[1] => {
    const policyRevision = objectIdHex(new Types.ObjectId()) as LowercaseObjectIdHex;
    return {
      kind: 'page-transition',
      actorKey: ownerHex,
      command: USER_HOME_COMMAND,
      idempotencyKey: identity,
      requestFingerprint: identity,
      intent: {
        version: 1,
        mode,
        transition: {
          kind: 'pointer',
          targetDigest: pointerTargetDigest({ mode, anchorPageId: page.pageId, anchorPath: page.path, targetPolicyId: policyId }),
          region: { kind: 'path-prefix', prefix: page.path },
        },
        pointer: {
          anchorPageId: objectIdHex(page.pageId),
          anchorPath: page.path,
          targetPolicyId: objectIdHex(policyId),
          targetHeadRevision: policyRevision,
          newPolicy: !retained,
          expected: {
            anchorPolicyId: null,
            anchorHeadRevision: null,
            inheritedPolicyId: objectIdHex(source._id),
            inheritedHeadRevision: source.headRevision,
            ...(root ? { defaultPolicyId: objectIdHex(root._id), defaultHeadRevision: root.headRevision } : {}),
          },
          removalDigest: null,
          actorId: ownerHex,
          source: 'system',
          historyAction: 'install',
          linkClaimRetirement: null,
          authorization: USER_HOME_AUTHORIZATION,
        },
        policy: {
          policyId: objectIdHex(policyId),
          policyRevision,
          expectedHeadRevision: retained?.headRevision ?? null,
          ownerId: ownerHex,
          ...(root ? { followsDefault: true } : {}),
        },
        bindings,
        confirmation: { destructive: false },
        audit: null,
        invalidation: { kind: 'policy', policyId: objectIdHex(policyId) },
      },
      owner: newOwner(),
    };
  };

  let identity = sha256Hex(JSON.stringify(sourceState));
  let begun = await beginAuthorizationOperation(crowi, request(identity));
  // An install that gave up on its region does not answer for this one: each such failure names the next identity.
  while (begun.kind === 'replay' && begun.state === 'failed' && gaveUpOnRegion(begun.result)) {
    const failed = await readAuthorizationOperationByIdentity(crowi, { actorKey: ownerHex, command: USER_HOME_COMMAND, idempotencyKey: identity });
    if (!failed) break;
    identity = sha256Hex(JSON.stringify([...sourceState, objectIdHex(failed._id)]));
    begun = await beginAuthorizationOperation(crowi, request(identity));
  }

  if (begun.kind === 'busy') return pending('gate-busy');
  if (begun.kind === 'replay') return begun.state === 'succeeded' ? DONE : codeOfFailure(begun.result);
  if (begun.kind !== 'created' && begun.kind !== 'resume') return pending('operation-failed');
  const executed =
    begun.kind === 'created'
      ? await beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context())
      : await reconcilePointerOperation(crowi, begun.operation, begun.token, context());
  return executed.outcome === 'completed' ? DONE : codeOfPending(crowi, begun.operation._id);
}

/** Add the owner's `manage` to one anchor's stored bindings, keeping every other binding as it is. */
async function addOwnerToAnchor(
  crowi: Crowi,
  anchor: { _id: Types.ObjectId; head: PolicySnapshotHead },
  ownerId: Types.ObjectId,
): Promise<EnsureUserHomeResult> {
  if (isFollowsDefaultHead(anchor.head)) {
    // Stores nothing to add, but it has to decide something: a broken snapshot or default throws.
    await readEffectiveBindings(crowi, anchor.head);
    return DONE;
  }
  const stored = await readCurrentPolicyGrants(crowi, anchor.head);
  const ownerHex = objectIdHex(ownerId);
  if (hasOwnerManage(stored, ownerHex)) return DONE;
  const page = await loadRawPageVersionEvidence(crowi, anchor._id);
  if (!page) return DONE;
  if (await isPreviousOwnersPage(crowi, { pageId: anchor._id, path: page.path, ownHead: anchor.head, ownerId })) return HELD_BACK;
  const applied = await runUserHomePolicyEdit(crowi, {
    pageId: anchor._id,
    ownerId,
    head: anchor.head,
    accessGeneration: page.accessGeneration,
    bindings: withOwnerBinding(
      stored.map((b) => ({ ...b })),
      ownerHex,
    ),
  });
  if (applied === 'done') return DONE;
  return pending(applied === 'failed' ? 'operation-failed' : 'obligation-pending');
}

/**
 * Idempotent. Gives the owner of `/user/<username>` what the range promises them, as far as it can now; `pending` is what
 * a later call (an activation retry, an administrator's retry) picks up.
 */
export async function ensureUserHomeAccess(crowi: Crowi, username: string): Promise<EnsureUserHomeResult> {
  if (readRequestAuthority(crowi).mode !== 'model') return DONE;
  return inTurn(crowi, () => asUnusable(() => applyUserHomeAccess(crowi, username)));
}

const TURN_WAIT_MS = 2_000;
/** The last call of each instance's queue; it never rejects. */
const turns = new WeakMap<Crowi, Promise<unknown>>();

/**
 * One call at a time in this process. They share the wiki-wide gate, and one that loses it to another leaves an
 * operation nobody can take over until its lease lapses, so users activated together would all wait for that. A call
 * whose turn does not come soon ends as `gate-busy`: somebody may be waiting for the answer.
 */
async function inTurn(crowi: Crowi, run: () => Promise<EnsureUserHomeResult>): Promise<EnsureUserHomeResult> {
  let state: 'waiting' | 'running' | 'given-up' = 'waiting';
  const turn = (turns.get(crowi) ?? Promise.resolve()).then(() => {
    if (state === 'given-up') return pending('gate-busy');
    state = 'running';
    return run();
  });
  turns.set(
    crowi,
    turn.catch(() => undefined),
  );
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<EnsureUserHomeResult>((resolve) => {
    timer = setTimeout(() => {
      if (state === 'running') return;
      state = 'given-up';
      resolve(pending('gate-busy'));
    }, TURN_WAIT_MS);
  });
  try {
    return await Promise.race([turn, patience]);
  } finally {
    clearTimeout(timer);
  }
}

/** A stored row that cannot be read is an outcome of the call, not a failure of it. */
async function asUnusable(run: () => Promise<EnsureUserHomeResult>): Promise<EnsureUserHomeResult> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SnapshotIntegrityError || err instanceof PageEvidenceMalformedError) return pending('unusable');
    throw err;
  }
}

async function addOwnerBelow(crowi: Crowi, anchorId: Types.ObjectId, ownerId: Types.ObjectId): Promise<EnsureUserHomeResult> {
  const evidence = await loadRawPageVersionEvidence(crowi, anchorId);
  const head = evidence ? await readOwnAnchorPolicy(crowi, { _id: evidence.pageId, effectiveAccessPolicyId: evidence.effectiveAccessPolicyId }) : null;
  return head ? addOwnerToAnchor(crowi, { _id: anchorId, head }, ownerId) : DONE;
}

async function applyUserHomeAccess(crowi: Crowi, username: string): Promise<EnsureUserHomeResult> {
  const path = `/user/${username}`;
  const row = await readHomeRow(crowi, username);
  if (!row || (row.redirectTo ?? null) !== null || row.status === STATUS_DELETED) return DONE;
  const ownerId = await resolveUserHomeOwner(crowi, path);
  if (!ownerId) return DONE;
  const pageId = row._id as Types.ObjectId;

  const resumed = await resumePendingInstall(crowi, path);
  if (resumed) return resumed;
  if ((await readPointerOperationGate(crowi)).operationId || (await findOverlappingPendingTopology(crowi, path))) return pending('gate-busy');

  const page = await loadRawPageVersionEvidence(crowi, pageId);
  if (!page) return DONE;
  if (page.accessPolicyTransition !== null) return pending(await codeOfMarker(crowi, page.accessPolicyTransition.operationId));

  const own = await readOwnAnchorPolicy(crowi, { _id: page.pageId, effectiveAccessPolicyId: page.effectiveAccessPolicyId });
  const home = own ? await addOwnerToAnchor(crowi, { _id: page.pageId, head: own }, ownerId) : await installHomePolicy(crowi, page, ownerId);
  if (home.state !== 'done') return home;

  let heldBack = home.heldBack ?? 0;
  // Shallowest first: what an anchor was given decides for the ones below it.
  const below = (await nestedAnchors(crowi, path, page.pageId)).sort((a, b) => a.path.length - b.path.length);
  // One anchor that can never be done does not keep the others from being done.
  let settled: EnsureUserHomeResult | null = null;
  for (const anchor of below) {
    const added = await asUnusable(() => addOwnerBelow(crowi, anchor._id, ownerId));
    if (added.state === 'done') heldBack += added.heldBack ?? 0;
    else if (isSettledUserHomeCode(added.code)) settled ??= added;
    else return added;
  }
  if (settled) return settled;
  return heldBack > 0 ? { state: 'done', heldBack } : DONE;
}

/** `ensureUserHomeAccess` for a caller whose own work has already happened: a failure is logged, never thrown. */
export async function ensureUserHomeAccessQuietly(crowi: Crowi, username: string): Promise<EnsureUserHomeResult> {
  try {
    const result = await ensureUserHomeAccess(crowi, username);
    if (result.state === 'pending') logger().warn('user page access is not finished', { code: result.code });
    return result;
  } catch (err) {
    logger().warn('user page access could not be prepared', { errorName: err instanceof Error ? err.name : 'unknown' });
    return pending('obligation-pending');
  }
}
