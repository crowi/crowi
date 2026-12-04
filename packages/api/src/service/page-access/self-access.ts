import type { PageOperations, SelfAccessResponse, SelfBinding } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AuthorizationReadBudget,
  AuthorizationReadBudgetExceededError,
  readBudgetMaxTimeMs,
  guarded,
  SnapshotIntegrityError,
} from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex, type PrincipalKey, principalKeyOf } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { type PagePermissionLevel } from 'src/models/page-permission-level';
import { DECISION_PAGE_FIELDS, type DecisionPageEvidence, normalizeDecisionPageEvidence, normalizeReadPageEvidence } from 'src/models/page-read-evidence';
import { readAllActiveRoles, readEveryoneRole } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { type CallerAccessCredential, type PageOperationEligibility, projectCallerAccess } from '../page-caller-access';
import {
  decideByModel,
  decisionEvidenceKey,
  describeModelHandle,
  describeModelPage,
  isHiddenByLifecycle,
  modelHandleRestsOnEvidence,
  operationEligibility,
  readActiveUserPrimary,
  readRequestAuthority,
  resolveModelAccessContext,
} from '../page-authorization-evaluator';
import { type NamedRole, readOwnRoleNames } from './active-roles';
import { readRoleUsagePages } from './admin-role-reads';
import { readVerifiedBindings, resolveNearestAnchor } from './anchor-resolver';
import { evaluateBindingLevel } from './effective-binding-level';

const MODULE = 'self-access';

const DEFAULT_LIMIT = 100;
const HEAD_CHUNK = 100;
const GRANT_CONCURRENCY = 8;
const POLICY_CONCURRENCY = 8;
const MAX_CANDIDATES = 10_000;
const REQUEST_DEADLINE_MS = 15_000;
const READ_MAX_TIME_MS = 2_000;
const MAX_ATTEMPTS = 3;

type Level = PagePermissionLevel;

export type SelfAccessReadResult = { kind: 'ok'; body: SelfAccessResponse } | { kind: 'model-required' } | { kind: 'actor-unavailable' };

/** A read that cannot answer safely. Carries only the class of failure: never an id, a path or driver text. */
export class SelfAccessReadError extends Error {
  readonly code: 'stale' | 'unavailable' | 'budget';

  constructor(code: 'stale' | 'unavailable' | 'budget') {
    super(`self access read failed: ${code}`);
    this.name = 'SelfAccessReadError';
    this.code = code;
  }
}

/** Test seams: the candidate ceiling and the request-wide read deadline. */
export type SelfAccessReadLimits = { maxCandidates?: number; deadlineMs?: number };

const ROOT_ELIGIBILITY: PageOperationEligibility = {
  readContent: false,
  addComment: false,
  editContent: true,
  revertRevision: false,
  writeAttachments: false,
  changePolicy: false,
};

/** The caller's effective level and Page operations at one anchor Page, for the credential in use. */
export function projectSelfPageAccess(input: { accountLevel: Level; credential: CallerAccessCredential; eligibility: PageOperationEligibility }): {
  effectiveLevel: Level;
  operations: PageOperations;
} {
  const { effectiveLevel, operations } = projectCallerAccess(input);
  return { effectiveLevel, operations };
}

/** The caller's effective level at the Wiki default. `createPage` is the necessary condition for creating under it, not a Page edit permission. */
export function projectSelfRootAccess(accountLevel: Level, credential: CallerAccessCredential): { effectiveLevel: Level; operations: { createPage: boolean } } {
  const { effectiveLevel, operations } = projectCallerAccess({ accountLevel, credential, eligibility: ROOT_ELIGIBILITY });
  return { effectiveLevel, operations: { createPage: operations.editContent } };
}

export type SelfCapture = Readonly<{
  actorId: Types.ObjectId;
  actorHex: string;
  generation: number;
  roles: readonly NamedRole[];
  implicitRoles: readonly NamedRole[];
  /** Active explicit Roles and `everyone`, as lowercase hex. */
  roleHexes: ReadonlySet<string>;
  principalKeys: readonly PrincipalKey[];
  /** Everything a later read must still match: generation, every Role's id and state revision, the authority. */
  signature: string;
}>;

const stale = () => new SelfAccessReadError('stale');
const unavailable = () => new SelfAccessReadError('unavailable');

/** Run an owner read, mapping an integrity failure or a spent budget to this read's own sanitized errors. */
async function owned<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) throw unavailable();
    if (err instanceof AuthorizationReadBudgetExceededError) throw new SelfAccessReadError('budget');
    throw err;
  }
}

const checkBudget = (budget: AuthorizationReadBudget) => {
  try {
    readBudgetMaxTimeMs(budget);
  } catch (err) {
    if (err instanceof AuthorizationReadBudgetExceededError) throw new SelfAccessReadError('budget');
    throw err;
  }
};

const sameHead = (a: PolicySnapshotHead, b: PolicySnapshotHead): boolean =>
  a._id.equals(b._id) &&
  a.scopeKey === b.scopeKey &&
  (a.anchorPageId?.toHexString() ?? null) === (b.anchorPageId?.toHexString() ?? null) &&
  a.headRevision === b.headRevision &&
  a.authorizationEpoch === b.authorizationEpoch;

/**
 * The caller's own authorization facts, from the primary: an active user, the active explicit Roles and the implicit
 * `everyone` Role. `null` when the caller is no longer an active user. A broken `everyone` or Roles that disagree with
 * the membership read fail the read; they are never an empty membership.
 */
export async function captureSelfActor(crowi: Crowi, actorId: Types.ObjectId, budget: AuthorizationReadBudget): Promise<SelfCapture | null> {
  checkBudget(budget);
  if (!(await readActiveUserPrimary(crowi, actorId))) return null;
  const state = await owned(() => readUserAuthorizationState(crowi, actorId, budget));
  const [activeRoles, everyone, roleNames] = await Promise.all([
    readAllActiveRoles(crowi, state.roleIds),
    readEveryoneRole(crowi),
    readOwnRoleNames(crowi, actorId),
  ]);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone') throw unavailable();

  const explicit = activeRoles.filter((role) => role.membership !== 'implicit-all');
  const explicitIds = new Set(explicit.map((role) => objectIdHex(role._id)));
  if (explicitIds.size !== roleNames.length || roleNames.some((role) => !explicitIds.has(role.id))) throw stale();

  const everyoneHex = objectIdHex(everyone._id);
  const roleHexes = new Set([...explicitIds, everyoneHex]);
  const principalKeys = [
    principalKeyOf({ principalType: 'user', principalId: objectIdHex(actorId) }),
    ...[...roleHexes].map((principalId) => principalKeyOf({ principalType: 'role', principalId })),
  ];
  const authority = readRequestAuthority(crowi);
  const signature = JSON.stringify([
    objectIdHex(actorId),
    state.generation,
    [...explicit].map((role) => [objectIdHex(role._id), role.stateRevision ? objectIdHex(role.stateRevision) : null]).sort(),
    [everyoneHex, everyone.stateRevision ? objectIdHex(everyone.stateRevision) : null],
    [authority.mode, authority.version],
  ]);
  return Object.freeze({
    actorId,
    actorHex: objectIdHex(actorId),
    generation: state.generation,
    roles: roleNames,
    implicitRoles: [{ id: everyoneHex, name: everyone.displayName }],
    roleHexes,
    principalKeys,
    signature,
  });
}

const bindingActor = (capture: SelfCapture) => ({ userId: capture.actorHex, roleIds: capture.roleHexes, claimPageIds: new Set<string>() });

/** The bindings that name the caller or one of the caller's Roles, in principalType / principalId order. */
function selfBindingsOf(capture: SelfCapture, bindings: readonly CanonicalPageAccessBinding[]): SelfBinding[] {
  const own: SelfBinding[] = [];
  for (const binding of bindings) {
    if (binding.principalType === 'role' && capture.roleHexes.has(binding.principalId)) {
      own.push({ principalType: 'role', principalId: binding.principalId, bindingLevel: binding.level });
    } else if (binding.principalType === 'user' && binding.principalId === capture.actorHex) {
      own.push({ principalType: 'user', principalId: binding.principalId, bindingLevel: binding.level });
    }
  }
  return own.sort((a, b) =>
    a.principalType === b.principalType
      ? a.principalId < b.principalId
        ? -1
        : a.principalId > b.principalId
          ? 1
          : 0
      : a.principalType < b.principalType
        ? -1
        : 1,
  );
}

type RootRead = {
  response: SelfAccessResponse['root'];
  policyId: Types.ObjectId;
  signature: string;
};

async function readRoot(crowi: Crowi, capture: SelfCapture, credential: CallerAccessCredential, budget: AuthorizationReadBudget): Promise<RootRead> {
  checkBudget(budget);
  const resolved = await resolveNearestAnchor(crowi, '/');
  if (resolved.kind !== 'ok') throw unavailable();
  const policy = resolved.anchor.policy;
  checkBudget(budget);
  const bindings = await readVerifiedBindings(crowi, policy);
  if (!bindings) throw unavailable();
  const accountLevel = evaluateBindingLevel(bindingActor(capture), bindings, null);
  const projected = projectSelfRootAccess(accountLevel, credential);
  return {
    response: {
      scope: 'root',
      bindings: selfBindingsOf(capture, bindings),
      accountLevel,
      effectiveLevel: projected.effectiveLevel,
      operations: projected.operations,
    },
    policyId: policy._id,
    signature: JSON.stringify([objectIdHex(policy._id), policy.headRevision, policy.authorizationEpoch, resolved.anchor.manifestDigest]),
  };
}

export type SelfRow = {
  head: PolicySnapshotHead;
  pageId: Types.ObjectId;
  path: string;
  evidenceKey: string;
  wire: SelfAccessResponse['policies'][number];
};

async function mapLimited<T, R>(items: readonly T[], concurrency: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += concurrency) out.push(...(await Promise.all(items.slice(i, i + concurrency).map(run))));
  return out;
}

/** The Page row as the primary holds it now, normalized as the handle normalizes it; `null` when missing or malformed. */
async function readPrimaryEvidence(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<Map<string, { evidence: DecisionPageEvidence; path: string }>> {
  const rows = await guarded(MODULE, () =>
    crowi
      .model('Page')
      .find({ _id: { $in: ids } })
      .select(DECISION_PAGE_FIELDS)
      .read('primary')
      .lean<Record<string, unknown>[]>()
      .exec(),
  );
  const out = new Map<string, { evidence: DecisionPageEvidence; path: string }>();
  for (const row of rows) {
    const evidence = normalizeDecisionPageEvidence(row);
    if (evidence && typeof row.path === 'string') out.set(objectIdHex(evidence.pageId), { evidence, path: row.path });
  }
  return out;
}

const ACCOUNT_LEVELS_DESCENDING = ['manage', 'edit', 'comment'] as const;

/**
 * One chunk of candidate policy heads: the verified own bindings, the readable anchor Pages (one page-scoped context
 * for the whole chunk), and the policies that are no longer applied dropped. Rows come out in policy id order and
 * stop at `room` rows.
 */
export async function readSelfPolicyChunk(
  crowi: Crowi,
  input: { capture: SelfCapture; credential: CallerAccessCredential; heads: readonly PolicySnapshotHead[]; room: number; budget: AuthorizationReadBudget },
): Promise<SelfRow[]> {
  const { capture, credential, budget } = input;
  const candidates: { head: PolicySnapshotHead; bindings: SelfBinding[] }[] = [];
  const verified = await mapLimited(input.heads, GRANT_CONCURRENCY, async (head) => {
    checkBudget(budget);
    return owned(() => readCurrentPolicyGrants(crowi, head, budget));
  });
  input.heads.forEach((head, i) => {
    const own = selfBindingsOf(capture, verified[i]);
    if (own.length > 0) candidates.push({ head, bindings: own });
  });
  if (candidates.length === 0) return [];

  checkBudget(budget);
  const pages = await readRoleUsagePages(
    crowi,
    candidates.flatMap(({ head }) => (head.anchorPageId ? [head.anchorPageId] : [])),
  );
  const pageById = new Map(pages.map((page) => [objectIdHex(page._id), page]));
  const present = candidates.filter(({ head }) => head.anchorPageId && pageById.has(objectIdHex(head.anchorPageId)));
  if (present.length === 0) return [];

  checkBudget(budget);
  const context = await resolveModelAccessContext(crowi, capture.actorId, {
    kind: 'page',
    pageIds: present.map(({ head }) => head.anchorPageId as Types.ObjectId),
  });
  if (context.kind === 'denied' || context.kind === 'unstable') throw stale();
  const handle = context.handle;
  const described = describeModelHandle(handle);
  if (described.actorGeneration !== capture.generation || described.authorityVersion !== readRequestAuthority(crowi).version) throw stale();

  const rows: SelfRow[] = [];
  for (const { head, bindings } of present) {
    if (rows.length >= input.room) break;
    const pageId = head.anchorPageId as Types.ObjectId;
    const page = pageById.get(objectIdHex(pageId))!;
    const evidence = normalizeReadPageEvidence(page as unknown as Record<string, unknown>);
    if (!evidence) throw unavailable();
    if (!modelHandleRestsOnEvidence(handle, pageId, evidence)) throw stale();
    if (isHiddenByLifecycle(evidence, capture.actorId, 'live')) continue;

    const description = describeModelPage(handle, pageId);
    if (description.kind === 'unversioned') throw description.code === 'unresolved-policy' ? unavailable() : stale();

    const opts = { readEntry: true as const, lifecycle: 'live' as const, redirect: 'pair' as const };
    const read = decideByModel(pageId, handle, 'read', opts);
    if (read === 'deny-hidden' || read === 'deny-forbidden') continue;
    if (read !== 'allow') throw stale();

    if (!description.effectivePolicyId.equals(head._id)) {
      // A retained policy this Page no longer applies: omit it only when both heads and the Page are unchanged.
      const [candidateNow, appliedNow, primary] = await Promise.all([
        owned(() => readCurrentPolicy(crowi, head._id, budget)),
        owned(() => readCurrentPolicy(crowi, description.effectivePolicyId, budget)),
        readPrimaryEvidence(crowi, [pageId]),
      ]);
      if (!candidateNow || !appliedNow) throw unavailable();
      const now = primary.get(objectIdHex(pageId));
      if (!sameHead(candidateNow, head) || !sameHead(appliedNow, description.head) || !now) throw stale();
      if (decisionEvidenceKey(now.evidence) !== decisionEvidenceKey(evidence) || now.path !== page.path) throw stale();
      continue;
    }
    if (!sameHead(description.head, head)) throw stale();

    let accountLevel: Level = 'read';
    for (const level of ACCOUNT_LEVELS_DESCENDING) {
      const decision = decideByModel(pageId, handle, level, opts);
      if (decision === 'allow') {
        accountLevel = level;
        break;
      }
      if (decision !== 'deny-forbidden') throw stale();
    }
    const projected = projectSelfPageAccess({ accountLevel, credential, eligibility: operationEligibility(evidence, page.path, capture.actorId, 'live') });
    rows.push({
      head,
      pageId,
      path: page.path,
      evidenceKey: decisionEvidenceKey(evidence),
      wire: {
        policyId: objectIdHex(head._id),
        anchor: { pageId: objectIdHex(pageId), path: page.path },
        bindings,
        accountLevel,
        effectiveLevel: projected.effectiveLevel,
        operations: projected.operations,
      },
    });
  }
  return rows;
}

type Verdict = { kind: 'current' } | { kind: 'moved' } | { kind: 'model-required' } | { kind: 'actor-unavailable' };

/** Whether everything this attempt rested on still reads the same: the caller, the Wiki default, and each returned or look-ahead policy and Page. */
export async function assertSelfSnapshotCurrent(
  crowi: Crowi,
  input: { capture: SelfCapture; credential: CallerAccessCredential; root: { signature: string }; rows: readonly SelfRow[]; budget: AuthorizationReadBudget },
): Promise<Verdict> {
  const { capture, budget } = input;
  if (readRequestAuthority(crowi).mode !== 'model') return { kind: 'model-required' };
  const again = await captureSelfActor(crowi, capture.actorId, budget);
  if (!again) return { kind: 'actor-unavailable' };
  if (again.signature !== capture.signature) return { kind: 'moved' };
  const root = await readRoot(crowi, capture, input.credential, budget);
  if (root.signature !== input.root.signature) return { kind: 'moved' };
  if (input.rows.length === 0) return { kind: 'current' };

  checkBudget(budget);
  const pages = await readPrimaryEvidence(
    crowi,
    input.rows.map((row) => row.pageId),
  );
  for (const row of input.rows) {
    const now = pages.get(objectIdHex(row.pageId));
    if (!now || now.path !== row.path || decisionEvidenceKey(now.evidence) !== row.evidenceKey) return { kind: 'moved' };
  }
  const heads = await mapLimited(input.rows, POLICY_CONCURRENCY, (row) => owned(() => readCurrentPolicy(crowi, row.head._id, budget)));
  for (const [i, row] of input.rows.entries()) {
    const head = heads[i];
    if (!head || !sameHead(head, row.head)) return { kind: 'moved' };
  }
  return { kind: 'current' };
}

async function attempt(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; credential: CallerAccessCredential; after?: Types.ObjectId; limit: number },
  budget: AuthorizationReadBudget,
  maxCandidates: number,
): Promise<SelfAccessReadResult | 'moved'> {
  const capture = await captureSelfActor(crowi, input.actorId, budget);
  if (!capture) return { kind: 'actor-unavailable' };
  const root = await readRoot(crowi, capture, input.credential, budget);

  const rows: SelfRow[] = [];
  let cursor = input.after;
  let examined = 0;
  for (;;) {
    checkBudget(budget);
    const page = await owned(() => readPolicyHeadsByPrincipals(crowi, { principalKeys: capture.principalKeys, after: cursor, limit: HEAD_CHUNK }, budget));
    examined += page.items.length;
    if (examined > maxCandidates) throw new SelfAccessReadError('budget');
    const heads = page.items.filter((head) => !head._id.equals(root.policyId) && head.anchorPageId !== null);
    rows.push(...(await readSelfPolicyChunk(crowi, { capture, credential: input.credential, heads, room: input.limit + 1 - rows.length, budget })));
    if (rows.length > input.limit || !page.next) break;
    cursor = page.next;
  }

  const verdict = await assertSelfSnapshotCurrent(crowi, { capture, credential: input.credential, root, rows, budget });
  if (verdict.kind === 'moved') return 'moved';
  if (verdict.kind !== 'current') return verdict;

  const returned = rows.slice(0, input.limit);
  return {
    kind: 'ok',
    body: {
      authorityMode: 'model',
      roles: [...capture.roles],
      implicitRoles: [...capture.implicitRoles],
      root: root.response,
      policies: returned.map((row) => row.wire),
      next: rows.length > input.limit ? objectIdHex(returned[returned.length - 1].head._id) : null,
    },
  };
}

/**
 * The caller's own access overview: Roles, the Wiki default, and one page of the readable policy anchors that name
 * the caller or one of the caller's Roles. Read-only. Everything one attempt rests on is captured in the request and
 * compared again at the end; a change in between discards the attempt, at most three times.
 */
export async function readSelfAccessOverview(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; credential: CallerAccessCredential; after?: Types.ObjectId; limit?: number },
  limits: SelfAccessReadLimits = {},
): Promise<SelfAccessReadResult> {
  const limit = input.limit ?? DEFAULT_LIMIT;
  const budget: AuthorizationReadBudget = { deadline: limits.deadlineMs ?? Date.now() + REQUEST_DEADLINE_MS, maxTimeMS: READ_MAX_TIME_MS };
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    if (readRequestAuthority(crowi).mode !== 'model') return { kind: 'model-required' };
    let result: SelfAccessReadResult | 'moved';
    try {
      result = await attempt(crowi, { ...input, limit }, budget, limits.maxCandidates ?? MAX_CANDIDATES);
    } catch (err) {
      // A change seen mid-attempt costs one attempt, like a mismatch found by the final check.
      if (!(err instanceof SelfAccessReadError) || err.code !== 'stale') throw err;
      result = 'moved';
    }
    if (result !== 'moved') return result;
  }
  throw stale();
}
