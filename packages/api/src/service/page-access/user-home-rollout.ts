/**
 * Brings the user pages that existed before up to what `user-home-access.ts` promises their owners, one user at a time
 * in the background of a running server. No progress is stored: each pass reads what every user has now and writes
 * only what is missing, so it can be stopped anywhere and run by several processes at once.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND } from 'src/models/access-components';
import { isObjectId, isRecord } from 'src/models/authorization-model-support';
import {
  findExpiredPendingOperations,
  listPendingPathPrefixOperations,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { UserDocument } from 'src/models/user';
import { drainUserActivation, ensureUserPage, type UserActivationDrainResult } from 'src/services/auth-registration';
import { createLogger } from 'src/util/logger';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { createPagePolicyEditResumer } from './anchor-ops';
import { segmentRegex } from './anchor-resolver';
import { createDefaultAuthorizationPorts, type DispatchContext, readOperationProgress, reclaimAuthorizationOperation } from './authorization-operations';
import { isFollowsDefaultHead } from './default-overlay';
import { reconcilePointerOperation, USER_HOME_COMMAND } from './pointer-operation';
import { type EnsureUserHomeResult, ensureUserHomeAccess, readHomeRow, resolveUserHomeOwner } from './user-home-access';

const RETRY_MS = 60_000;
const USER_BATCH = 100;
const OPERATION_BATCH = 100;
const PENDING_SCAN = 1_000;
/** A search backend that is down leaves a range hidden per user, so no further user is started after this many. */
const SEARCH_FAILED_LIMIT = 2;
/** Outcomes that stay as they are however often a pass is repeated; the next boot reads them again. */
const SETTLED_CODES: ReadonlySet<string> = new Set(['operation-failed', 'unusable']);

const logger = () => createLogger('crowi:authorization:user-home-rollout');
const errorNameOf = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');
const stubWriter = acquirePageWriteSite('service/page-access/user-home-rollout.ts#repointUserHomeStubs');

export type UserHomeRolloutReport = {
  done: number;
  skipped: number;
  pending: number;
  codes: Record<string, number>;
  /** Whether another pass can still move something on. */
  retry: boolean;
};

type UserRow = { _id: Types.ObjectId; username: string; status?: number };
type UserOutcome = { kind: 'done'; heldBack: number } | { kind: 'skipped'; code: string } | { kind: 'pending'; code: string };

const skipped = (code: string): UserOutcome => ({ kind: 'skipped', code });
const unfinished = (code: string): UserOutcome => (SETTLED_CODES.has(code) ? skipped(code) : { kind: 'pending', code });

/**
 * Point the redirect stubs of a user page's range that still follow the root at the page's own policy, so that old
 * addresses keep leading the owner to the Page after the default is narrowed. Only where that policy follows the
 * default, which decides the same for everyone else. Returns how many stubs moved.
 */
async function repointUserHomeStubs(crowi: Crowi, username: string): Promise<number> {
  const home = await readHomeRow(crowi, username);
  if (!home || !isObjectId(home.effectiveAccessPolicyId)) return 0;
  const head = await readCurrentPolicy(crowi, home.effectiveAccessPolicyId);
  if (!head?.anchorPageId?.equals(home._id as Types.ObjectId) || !isFollowsDefaultHead(head)) return 0;
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) return 0;

  const source = { redirectTo: { $ne: null }, effectiveAccessPolicyId: root._id, accessPolicyTransition: null, historyTransition: null };
  const stubs = await crowi
    .model('Page')
    .collection.find(
      { path: { $regex: segmentRegex(`/user/${username}`) }, status: { $ne: STATUS_DELETED }, ...source },
      { projection: { _id: 1 }, readPreference: 'primary' },
    )
    .toArray();
  let moved = 0;
  for (const stub of stubs) {
    const result = await stubWriter.updateOne(crowi, { _id: stub._id, ...source }, { $set: { effectiveAccessPolicyId: head._id } });
    moved += result.modifiedCount;
  }
  return moved;
}

/** Finish the user page operations a stopped process left behind, once their lease has lapsed. */
async function resumeExpiredOperations(crowi: Crowi): Promise<void> {
  const context: DispatchContext = { ports: createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
  const policyEdits = createPagePolicyEditResumer();
  const now = await readPrimaryServerTime(crowi);
  let after: Awaited<ReturnType<typeof findExpiredPendingOperations>>['next'] = null;
  do {
    const page: Awaited<ReturnType<typeof findExpiredPendingOperations>> = await findExpiredPendingOperations(crowi, {
      after,
      limit: OPERATION_BATCH,
      now,
    });
    for (const operation of page.items) {
      if (operation.command !== USER_HOME_COMMAND) continue;
      // Flagged for a person, or held by a recovery repair: theirs to move on.
      if (readOperationProgress(operation).recovery === 'required' || readRepairCorrelation(operation) !== null) continue;
      try {
        const reclaimed = await reclaimAuthorizationOperation(crowi, operation._id, `user-home-rollout:${objectIdHex(operation._id)}`);
        if (reclaimed.kind !== 'ok') continue;
        if (reclaimed.operation.kind === 'policy-edit') await policyEdits.resume(crowi, reclaimed.operation, reclaimed.token, context);
        else await reconcilePointerOperation(crowi, reclaimed.operation, reclaimed.token, context);
      } catch (err) {
        logger().warn('a user page operation could not be resumed', { operationId: objectIdHex(operation._id), errorName: errorNameOf(err) });
      }
    }
    after = page.next;
  } while (after);
}

/** The owners whose range is still hidden because the search update of their operation failed. */
async function readSearchFailedOwners(crowi: Crowi): Promise<Set<string>> {
  const owners = new Set<string>();
  for (const candidate of await listPendingPathPrefixOperations(crowi, { limit: PENDING_SCAN })) {
    const operation = await readAuthorizationOperationPrimary(crowi, candidate.id);
    if (operation?.command !== USER_HOME_COMMAND || operation.state !== 'pending') continue;
    if (isRecord(readOperationProgress(operation).strictFailure)) owners.add(operation.actorKey);
  }
  return owners;
}

async function hasLivePagesBelow(crowi: Crowi, username: string): Promise<boolean> {
  const row = await crowi
    .model('Page')
    .collection.findOne(
      { path: { $regex: segmentRegex(`/user/${username}`) }, redirectTo: null, status: { $ne: STATUS_DELETED } },
      { projection: { _id: 1 }, readPreference: 'primary' },
    );
  return row !== null;
}

/** Create the missing user page, the way the user's activation does. */
async function createUserHome(crowi: Crowi, userId: Types.ObjectId): Promise<UserActivationDrainResult> {
  const user = (await crowi.model('User').findById(userId).read('primary')) as UserDocument | null;
  if (!user) return { state: 'blocked', code: 'user-missing', creationPageId: null };
  const UserActivation = crowi.model('UserActivation');
  const marker = await UserActivation.findOne({ userId }).read('primary');
  if (marker?.status !== 'done') {
    await UserActivation.ensurePendingMarker(userId);
    return drainUserActivation(crowi, userId);
  }
  // A finished marker is never reopened: that would let a registration grant which is still valid be used again. The
  // creation is deduplicated by its path and by its identity under this marker instead.
  try {
    return await ensureUserPage(crowi, user, { activationId: marker._id, creationPageId: null });
  } catch {
    return { state: 'pending', code: 'home-create-failed', creationPageId: null };
  }
}

async function applyForUser(crowi: Crowi, user: UserRow): Promise<UserOutcome> {
  const path = `/user/${user.username}`;
  const home = await readHomeRow(crowi, user.username);
  if (home) {
    if ((home.redirectTo ?? null) !== null) return skipped('home-stub');
    if (home.status === STATUS_DELETED) return skipped('home-trashed');
    if ((home.accessPolicyTransition as { kind?: unknown } | null | undefined)?.kind === CREATION_MARKER_KIND) return skipped('home-creating');
  }
  if (!(await resolveUserHomeOwner(crowi, path))?.equals(user._id)) return skipped('home-not-owned');

  if (!home) {
    if (user.status !== crowi.model('User').STATUS_ACTIVE || !(await hasLivePagesBelow(crowi, user.username))) return { kind: 'done', heldBack: 0 };
    const created = await createUserHome(crowi, user._id);
    if (created.state === 'holding') return { kind: 'pending', code: 'home-holding' };
    if (created.state === 'blocked') return skipped(created.code);
    if (created.state === 'pending') return unfinished(created.code);
  }

  const access: EnsureUserHomeResult = await ensureUserHomeAccess(crowi, user.username);
  if (access.state === 'pending') return unfinished(access.code);
  await repointUserHomeStubs(crowi, user.username);
  return { kind: 'done', heldBack: access.heldBack ?? 0 };
}

async function readUsers(crowi: Crowi, after: Types.ObjectId | null): Promise<UserRow[]> {
  const User = crowi.model('User');
  return User.find({ status: { $ne: User.STATUS_DELETED }, username: { $type: 'string', $ne: '' }, ...(after ? { _id: { $gt: after } } : {}) })
    .sort({ _id: 1 })
    .limit(USER_BATCH)
    .select('_id username status')
    .read('primary')
    .lean<UserRow[]>()
    .exec();
}

/** One pass over every user. Nothing is written under legacy authority. */
export async function runUserHomeRolloutPass(crowi: Crowi, options: { stopped?: () => boolean } = {}): Promise<UserHomeRolloutReport> {
  const report: UserHomeRolloutReport = { done: 0, skipped: 0, pending: 0, codes: {}, retry: false };
  if (readRequestAuthority(crowi).mode !== 'model') return report;
  const count = (code: string) => {
    report.codes[code] = (report.codes[code] ?? 0) + 1;
  };

  await resumeExpiredOperations(crowi);
  const searchFailed = await readSearchFailedOwners(crowi);

  let interrupted = false;
  let after: Types.ObjectId | null = null;
  walk: for (;;) {
    const users: UserRow[] = await readUsers(crowi, after);
    for (const user of users) {
      if (options.stopped?.()) {
        interrupted = true;
        break walk;
      }
      if (searchFailed.size >= SEARCH_FAILED_LIMIT) break walk;
      const userId = objectIdHex(user._id);
      let outcome: UserOutcome;
      try {
        outcome = await applyForUser(crowi, user);
      } catch (err) {
        logger().warn('user page access could not be applied', { userId, errorName: errorNameOf(err) });
        outcome = { kind: 'pending', code: 'failed' };
      }
      if (outcome.kind === 'done') {
        report.done += 1;
        if (outcome.heldBack > 0) logger().info('pages left to a previous owner', { userId, heldBack: outcome.heldBack });
        continue;
      }
      count(outcome.code);
      report[outcome.kind] += 1;
      if (outcome.kind === 'skipped') logger().warn('user page access skipped', { userId, code: outcome.code });
      else if (outcome.code === 'search-failed') searchFailed.add(userId);
    }
    if (users.length < USER_BATCH) break;
    after = users[users.length - 1]._id;
  }

  // An operation left pending at the start counts too, for a user this pass did not reach.
  report.retry = interrupted || report.pending > 0 || searchFailed.size > 0;
  // Operators read the "finished" line as completion, so a pass cut short must not log it.
  logger().info(interrupted ? 'user page access pass stopped' : 'user page access pass finished', {
    done: report.done,
    skipped: report.skipped,
    pending: report.pending,
    codes: report.codes,
    retry: report.retry,
  });
  return report;
}

/**
 * Run passes until nothing is left that another one could move on. `shutdown` starts no further user; the one in
 * progress is left for the next boot to finish.
 */
export function startUserHomeRollout(crowi: Crowi): { shutdown(): Promise<void> } {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    let retry = true;
    try {
      ({ retry } = await runUserHomeRolloutPass(crowi, { stopped: () => stopped }));
    } catch (err) {
      logger().warn('user page access pass failed', { errorName: errorNameOf(err) });
    }
    if (retry && !stopped) {
      timer = setTimeout(() => void run(), RETRY_MS);
      timer.unref();
    }
  };
  if (readRequestAuthority(crowi).mode === 'model') void run();
  return {
    async shutdown() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
