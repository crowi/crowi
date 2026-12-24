/**
 * "Sync now" (RFC-0028 §7.8): read every linked user's roles through the provider's member directory and
 * apply them, without waiting for each user to sign in.
 *
 * A run is not atomic and keeps no record of itself: whatever it does not reach or cannot read, a later run
 * computes again from the stored memberships.
 */
import { randomBytes } from 'node:crypto';
import type { ExternalDirectoryUnavailableError, SyncRunResult } from '@crowi/api-contract';
import type { ExternalMemberLookup } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { listExternalGroupRoles, lookupExternalMember, type NamedMemberDirectory, resolveMemberDirectory } from 'src/auth/external-member-directory';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import type { UserIdentityDocument } from 'src/models/user-identity';
import { syncExternalRoles } from './external-role-sync';

/**
 * No further user is started past this. A run then answers within the 60 seconds a reverse proxy commonly
 * waits, so the administrator always receives `next`.
 */
export const SYNC_NOW_START_DEADLINE_MS = 25_000;

export const SYNC_NOW_DEPARTED_LIST_MAX = 500;

const IDENTITY_BATCH_SIZE = 100;

export interface SyncNowInput {
  provider: string;
  actorId: Types.ObjectId;
  /** Continue after this identity. */
  after?: Types.ObjectId;
}

/** Test seams. */
export interface SyncNowOptions {
  now?: () => number;
  runDeadlineMs?: number;
  sync?: typeof syncExternalRoles;
  newRunId?: () => string;
}

export type SyncNowOutcome =
  | { kind: 'unavailable'; reason: ExternalDirectoryUnavailableError['error']['details']['reason'] | 'unknown-provider' }
  | { kind: 'done'; result: SyncRunResult };

type Departure = SyncRunResult['departed'][number]['reason'];
type StopReason = NonNullable<SyncRunResult['stoppedBy']>;

/** What a lookup says to sync, or `null` when it says nothing about the user's roles. */
function reportOfLookup(lookup: ExternalMemberLookup): { reported: readonly string[]; departed: Departure | null } | null {
  if (lookup.kind === 'failed') return null;
  if (lookup.kind === 'not-a-member') return { reported: [], departed: 'left' };
  if (lookup.gate === 'required-role-missing') return { reported: [], departed: 'required-role-missing' };
  return { reported: lookup.externalRoles, departed: null };
}

export async function runExternalRoleSyncNow(crowi: Crowi, input: SyncNowInput, options: SyncNowOptions = {}): Promise<SyncNowOutcome> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = options.runDeadlineMs ?? SYNC_NOW_START_DEADLINE_MS;
  const outOfTime = () => now() - startedAt >= deadlineMs;

  const resolved = resolveMemberDirectory(crowi, input.provider);
  if (resolved.kind !== 'ready') {
    return { kind: 'unavailable', reason: resolved.kind === 'unavailable' ? resolved.reason : 'unknown-provider' };
  }
  // A group the bot cannot read would make every member look gone, so it is read once before anyone is.
  const groupRoles = await listExternalGroupRoles(resolved.directory);
  if (groupRoles.kind === 'failed') return { kind: 'unavailable', reason: groupRoles.reason };

  const run: Run = {
    crowi,
    input,
    directory: resolved.directory,
    runId: (options.newRunId ?? (() => randomBytes(16).toString('hex')))(),
    sync: options.sync ?? syncExternalRoles,
    outOfTime,
    result: {
      counts: { reconciled: 0, changed: 0, unchanged: 0, failed: 0, notReached: 0 },
      deltas: { applied: 0, pending: 0, refused: 0, notSettled: 0, notStarted: 0 },
      departed: [],
      departedTruncated: false,
    },
  };

  const UserIdentity = crowi.model('UserIdentity');
  const identitiesAfter = (after: Types.ObjectId | string | undefined) => ({ provider: input.provider, ...(after ? { _id: { $gt: after } } : {}) });
  let cursor = input.after;
  let lastProcessed = input.after;
  let stoppedBy: StopReason | null = null;
  while (stoppedBy === null) {
    const identities = await UserIdentity.find(identitiesAfter(cursor)).sort({ _id: 1 }).limit(IDENTITY_BATCH_SIZE).read('primary').exec();
    for (const identity of identities) {
      stoppedBy = await syncIdentity(run, identity);
      if (stoppedBy !== null) break;
      lastProcessed = identity._id;
    }
    if (identities.length < IDENTITY_BATCH_SIZE) break;
    cursor = identities[identities.length - 1]._id;
  }

  let next: string | null = null;
  if (stoppedBy !== null) {
    next = lastProcessed ? objectIdHex(lastProcessed) : '';
    run.result.counts.notReached = await UserIdentity.countDocuments(identitiesAfter(next)).read('primary').exec();
  }
  return { kind: 'done', result: { runId: run.runId, ...run.result, next, stoppedBy } };
}

interface Run {
  crowi: Crowi;
  input: SyncNowInput;
  directory: NamedMemberDirectory;
  runId: string;
  sync: typeof syncExternalRoles;
  outOfTime: () => boolean;
  result: Pick<SyncRunResult, 'counts' | 'deltas' | 'departed' | 'departedTruncated'>;
}

/** Sync one linked user and count the outcome. A returned reason means the run stops with this user unprocessed. */
async function syncIdentity(run: Run, identity: Pick<UserIdentityDocument, 'userId' | 'providerUserId'>): Promise<StopReason | null> {
  const { crowi, input, result } = run;
  if (run.outOfTime()) return 'deadline';

  const User = crowi.model('User');
  const user = await User.findById(identity.userId).select('_id username name status').read('primary').exec();
  if (!user) {
    result.counts.failed++;
    return null;
  }
  // Deleting a user keeps the row and its identity link: passed over, and not part of any outcome count.
  if (user.status === User.STATUS_DELETED) return null;

  const lookup = await lookupExternalMember(run.directory, identity.providerUserId);
  // Going on would fail everyone behind this user too, and a run from the start would never get past them.
  if (lookup.kind === 'failed' && lookup.reason === 'rate-limited') return 'rate-limited';
  // A lookup can take seconds; a sync started with no time left would leave this user behind `next` unchanged.
  if (run.outOfTime()) return 'deadline';
  const report = reportOfLookup(lookup);
  if (!report) {
    result.counts.failed++;
    return null;
  }

  const synced = await run.sync(crowi, {
    provider: input.provider,
    userId: user._id,
    actorId: input.actorId,
    reported: report.reported,
    scope: { kind: 'sync-now', runId: run.runId, userId: objectIdHex(user._id) },
  });

  if (report.departed) {
    if (result.departed.length < SYNC_NOW_DEPARTED_LIST_MAX) {
      result.departed.push({ userId: objectIdHex(user._id), username: user.username, name: user.name, status: user.status, reason: report.departed });
    } else {
      result.departedTruncated = true;
    }
  }

  if (synced.kind === 'skipped') {
    result.counts.failed++;
    return null;
  }
  const { kind: _kind, ...deltas } = synced;
  for (const key of Object.keys(deltas) as (keyof typeof deltas)[]) result.deltas[key] += deltas[key];
  if (deltas.notStarted > 0) {
    result.counts.failed++;
    return null;
  }
  result.counts.reconciled++;
  result.counts[deltas.applied > 0 ? 'changed' : 'unchanged']++;
  return null;
}
