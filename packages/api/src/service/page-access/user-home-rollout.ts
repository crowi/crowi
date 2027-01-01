/**
 * Brings the user pages that existed before up to what `user-home-access.ts` promises their owners, one user at a time
 * in the background of a running server. No progress is stored: each pass reads what every user has now and writes
 * only what is missing, so it can be stopped anywhere and run by several processes at once.
 */
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND } from 'src/models/access-components';
import { isObjectId, isRecord, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  findExpiredPendingOperations,
  listPendingOperationsOfCommand,
  readPrimaryServerTime,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { UserDocument } from 'src/models/user';
import { drainUserActivation, ensureUserPage, isLiveSeededHome, type UserActivationDrainResult } from 'src/services/auth-registration';
import { createLogger } from 'src/util/logger';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { createPagePolicyEditResumer } from './anchor-ops';
import { readVerifiedBindings, segmentFilter } from './anchor-resolver';
import {
  createDefaultAuthorizationPorts,
  type DispatchContext,
  isHeldForPerson,
  readOperationProgress,
  reclaimAuthorizationOperation,
} from './authorization-operations';
import { isFollowsDefaultHead } from './default-overlay';
import { cancelHierarchyCreation } from './hierarchy-creation';
import { USER_HOME_COMMAND } from './pointer-commands';
import { reconcilePointerOperation } from './pointer-operation';
import { type EnsureUserHomeResult, ensureUserHomeAccess, isSettledUserHomeCode, readHomeRow, resolveUserHomeOwner } from './user-home-access';

const FOLLOW_UP_MS = 1_000;
const RETRY_MS = 60_000;
const MAX_RETRY_MS = 60 * 60_000;
const USER_BATCH = 100;
const OPERATION_BATCH = 100;
const PENDING_SCAN = 1_000;
/** A search backend that is down leaves a range hidden per user, so no further user is started after this many. */
const SEARCH_FAILED_LIMIT = 2;

const logger = () => createLogger('crowi:authorization:user-home-rollout');
const errorNameOf = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');
const stubWriter = acquirePageWriteSite('service/page-access/user-home-rollout.ts#repointUserHomeStubs');

export type UserHomeRolloutReport = {
  done: number;
  skipped: number;
  pending: number;
  codes: Record<string, number>;
  /** The ids of the users counted as `pending`. */
  pendingUsers: Set<string>;
  /** User page operations left pending that a pass can still finish. */
  openOperations: number;
  /** Whether another pass can still move something on. */
  retry: boolean;
};

type UserRow = { _id: Types.ObjectId; username: string; status?: number };
type UserOutcome = { kind: 'done'; heldBack: number } | { kind: 'skipped'; code: string } | { kind: 'pending'; code: string };

const skipped = (code: string): UserOutcome => ({ kind: 'skipped', code });
/** A settled outcome is not worth another pass; the next boot reads it again. */
const unfinished = (code: string): UserOutcome => (isSettledUserHomeCode(code) ? skipped(code) : { kind: 'pending', code });

/**
 * Point the redirect stubs of a user page's range that still follow the root at the page's own policy, so that old
 * addresses keep leading the owner to the Page after the default is narrowed. Only where that policy follows the
 * default, which decides the same for everyone else. Returns how many stubs moved.
 */
async function repointUserHomeStubs(crowi: Crowi, username: string): Promise<number> {
  const home = await readHomeRow(crowi, username);
  // A marker says the user page's own policy is still being applied.
  if (!home || !isObjectId(home.effectiveAccessPolicyId) || (home.accessPolicyTransition ?? null) !== null) return 0;
  let head: PolicySnapshotHead | null;
  try {
    head = await readCurrentPolicy(crowi, home.effectiveAccessPolicyId);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return 0;
    throw err;
  }
  if (!head?.anchorPageId?.equals(home._id as Types.ObjectId) || !isFollowsDefaultHead(head)) return 0;
  // A stub is never moved to a policy that cannot decide anything.
  if (!(await readVerifiedBindings(crowi, head))) return 0;
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) return 0;

  const source = { redirectTo: { $ne: null }, effectiveAccessPolicyId: root._id, accessPolicyTransition: null, historyTransition: null };
  const stubs = await crowi
    .model('Page')
    .collection.find(
      { ...segmentFilter('path', `/user/${username}`), status: { $ne: STATUS_DELETED }, ...source },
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
      if (isHeldForPerson(operation)) continue;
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

/** The user page operations a pass can still finish. One held for a person is not one, however long it stays. */
async function readOpenOperations(crowi: Crowi): Promise<AuthorizationOperationDocument[]> {
  const pending = await listPendingOperationsOfCommand(crowi, { command: USER_HOME_COMMAND, limit: PENDING_SCAN });
  return pending.filter((operation) => !isHeldForPerson(operation));
}

async function hasLivePagesBelow(crowi: Crowi, username: string): Promise<boolean> {
  const row = await crowi
    .model('Page')
    .collection.findOne(
      { ...segmentFilter('path', `/user/${username}`), redirectTo: null, status: { $ne: STATUS_DELETED } },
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
    return drainUserActivation(crowi, userId, { followUp: false });
  }
  // A finished marker is never reopened: that would let a registration grant which is still valid be used again. The
  // creation is deduplicated by its path and by its identity under this marker instead.
  try {
    return await ensureUserPage(crowi, user, { activationId: marker._id, creationPageId: null });
  } catch {
    return { state: 'pending', code: 'home-create-failed', creationPageId: null };
  }
}

/**
 * Withdraw the user page creations whose path a live page already holds: they can never publish, and nothing else would
 * look at them again. Creating the page answers before it knows that it lost when the winner holds the wiki-wide gate,
 * and a finished activation marker keeps no id of what was left. Returns whether a failure left one for another pass.
 */
async function withdrawLostHomeCreations(crowi: Crowi): Promise<boolean> {
  const Page = crowi.model('Page');
  const prepared = (await Page.collection
    .find(
      { 'creationReceipt.state': 'prepared', 'creationReceipt.command': 'user-home' },
      { projection: { 'creationReceipt.requestedPath': 1 }, readPreference: 'primary' },
    )
    .toArray()) as unknown as { _id: Types.ObjectId; creationReceipt: { requestedPath: string } }[];
  let left = false;
  for (const { _id, creationReceipt } of prepared) {
    try {
      const home = await Page.collection.findOne(
        { path: creationReceipt.requestedPath },
        { projection: { redirectTo: 1, status: 1, revision: 1, currentRevision: 1 }, readPreference: 'primary' },
      );
      if (home && isLiveSeededHome(home)) await cancelHierarchyCreation(crowi, { pageId: _id, requester: { kind: 'internal' } });
    } catch (err) {
      left = true;
      logger().warn('a user page creation that lost its path could not be withdrawn', { pageId: objectIdHex(_id), errorName: errorNameOf(err) });
    }
  }
  return left;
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
  // Also when something below is not done: the user page itself may be.
  await repointUserHomeStubs(crowi, user.username);
  if (access.state === 'pending') return unfinished(access.code);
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
  const report: UserHomeRolloutReport = { done: 0, skipped: 0, pending: 0, codes: {}, pendingUsers: new Set(), openOperations: 0, retry: false };
  if (readRequestAuthority(crowi).mode !== 'model') return report;
  const count = (code: string) => {
    report.codes[code] = (report.codes[code] ?? 0) + 1;
  };

  await resumeExpiredOperations(crowi);
  // The owners whose range is still hidden because the search update of their operation failed.
  const searchFailed = new Set(
    (await readOpenOperations(crowi)).filter((operation) => isRecord(readOperationProgress(operation).strictFailure)).map((operation) => operation.actorKey),
  );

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
      else {
        report.pendingUsers.add(userId);
        if (outcome.code === 'search-failed') searchFailed.add(userId);
      }
    }
    if (users.length < USER_BATCH) break;
    after = users[users.length - 1]._id;
  }

  const creationsLeft = !interrupted && (await withdrawLostHomeCreations(crowi));
  // A pending operation counts too: its user can already read as done, with history and notifications still owed.
  report.openOperations = (await readOpenOperations(crowi)).length;
  report.retry = interrupted || report.pending > 0 || searchFailed.size > 0 || report.openOperations > 0 || creationsLeft;
  // Operators read the "finished" line as completion, so a pass cut short must not log it.
  // Pages whose search update failed stay hidden until it succeeds, so that is a warning.
  logger()[searchFailed.size > 0 ? 'warn' : 'info'](interrupted ? 'user page access pass stopped' : 'user page access pass finished', {
    done: report.done,
    skipped: report.skipped,
    pending: report.pending,
    codes: report.codes,
    retry: report.retry,
  });
  return report;
}

/**
 * How long to wait after a pass. A minute, unless the pass before moved nobody on and no operation is waiting to be
 * finished: then twice the last wait, up to an hour.
 */
export function nextRolloutDelayMs(
  previous: { delayMs: number; pendingUsers: ReadonlySet<string> } | null,
  report: Pick<UserHomeRolloutReport, 'pendingUsers' | 'openOperations'>,
): number {
  if (!previous || report.openOperations > 0 || [...previous.pendingUsers].some((userId) => !report.pendingUsers.has(userId))) return RETRY_MS;
  return Math.min(previous.delayMs * 2, MAX_RETRY_MS);
}

/**
 * Finish the user pages of activations that ended before theirs was ready, one user at a time: they share one wiki-wide
 * gate, so users activated together get in each other's way. Returns whether another round can still move one on.
 */
export async function drainPendingActivations(crowi: Crowi, options: { stopped?: () => boolean } = {}): Promise<boolean> {
  const User = crowi.model('User');
  // A blocked one waits for an administrator.
  const rows = await crowi
    .model('UserActivation')
    .find({ status: { $ne: 'done' }, homeState: { $ne: 'blocked' } })
    .sort({ _id: 1 })
    .select('userId homeCode')
    .read('primary')
    .lean<{ userId: Types.ObjectId; homeCode?: string | null }[]>()
    .exec();
  let again = false;
  let searchFailed = 0;
  for (const { userId, homeCode } of rows) {
    if (options.stopped?.()) return false;
    if (homeCode && isSettledUserHomeCode(homeCode)) continue;
    // Not claimed for a user who is not active: the activation itself may be about to claim it.
    if (!(await User.exists({ _id: userId, status: User.STATUS_ACTIVE }).read('primary'))) continue;
    const outcome = await drainUserActivation(crowi, userId, { followUp: false });
    again ||= outcome.state === 'holding' || (outcome.state === 'pending' && !isSettledUserHomeCode(outcome.code));
    if (outcome.state === 'pending' && outcome.code === 'search-failed' && ++searchFailed >= SEARCH_FAILED_LIMIT) break;
  }
  return again;
}

/** Runs {@link drainPendingActivations} soon after it is asked to, and again at growing intervals while that helps. */
function createActivationFollowUp(crowi: Crowi): { request(): void; stop(): void } {
  let stopped = false;
  let running = false;
  let requested = false;
  let delayMs = FOLLOW_UP_MS;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => void run(), delayMs);
    timer.unref();
  };
  const run = async (): Promise<void> => {
    running = true;
    requested = false;
    let again = true;
    try {
      again = await drainPendingActivations(crowi, { stopped: () => stopped });
    } catch (err) {
      logger().warn('pending user pages could not be finished', { errorName: errorNameOf(err) });
    }
    running = false;
    if (stopped || !(again || requested)) return;
    delayMs = requested ? FOLLOW_UP_MS : Math.min(delayMs * 2, MAX_RETRY_MS);
    schedule();
  };
  return {
    request() {
      if (stopped) return;
      requested = true;
      if (running) return;
      delayMs = FOLLOW_UP_MS;
      schedule();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/**
 * Run passes until nothing is left that another one could move on, and finish the activations whose user page was not
 * ready when they ended: the ones left at boot, and each one reported through `followUpActivations`. `shutdown` starts
 * no further user; the one in progress is left for the next boot to finish.
 */
export function startUserHomeRollout(crowi: Crowi): { followUpActivations(): void; shutdown(): Promise<void> } {
  const followUp = createActivationFollowUp(crowi);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let previous: Parameters<typeof nextRolloutDelayMs>[0] = null;
  const run = async (): Promise<void> => {
    let delayMs = RETRY_MS;
    try {
      const report = await runUserHomeRolloutPass(crowi, { stopped: () => stopped });
      if (!report.retry) return;
      delayMs = nextRolloutDelayMs(previous, report);
      previous = { delayMs, pendingUsers: report.pendingUsers };
    } catch (err) {
      logger().warn('user page access pass failed', { errorName: errorNameOf(err) });
      previous = null;
    }
    if (!stopped) {
      timer = setTimeout(() => void run(), delayMs);
      timer.unref();
    }
  };
  if (readRequestAuthority(crowi).mode === 'model') {
    void run();
    followUp.request();
  }
  return {
    followUpActivations: () => followUp.request(),
    async shutdown() {
      stopped = true;
      followUp.stop();
      clearTimeout(timer);
    },
  };
}
