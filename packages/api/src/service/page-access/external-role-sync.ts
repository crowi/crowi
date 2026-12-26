/**
 * Applying an auth provider's external role report to the memberships of the Roles it owns (RFC-0028 §7).
 *
 * Each added or removed membership is its own administrative operation, so a run is not atomic: whatever a run
 * leaves undone, the next sign-in computes again from the stored state. Nothing here throws, and no result
 * decides whether a sign-in or an unlink succeeds.
 */
import { Types } from 'mongoose';
import { normalizeExternalRoles } from 'src/auth/external-roles';
import type Crowi from 'src/crowi';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { readAuthorizationOperationByIdentity } from 'src/models/authorization-operation';
import { comparePrincipalKeys, objectIdHex } from 'src/models/page-access-canonical';
import { readAllActiveRoles } from 'src/models/role';
import { readProviderMappings } from 'src/models/role-external-key';
import { MAX_ROLES_PER_USER, readUserAuthorizationState } from 'src/models/user-authorization-state';
import { createLogger } from 'src/util/logger';
import {
  type AdminOperationOutcome,
  createAdminAuthorizationDispatcher,
  type MembershipAction,
  membershipCommandOf,
  runMembershipChange,
} from './admin-operations';
import type { AuthorizationOperationDispatcher } from './authorization-operations';
import { isRoleSyncingProvider, readRoleOwnerships } from './role-ownership';

/** The idempotency keys of sync operations live in this namespace; a raw request never gets to use it. */
export const EXTERNAL_SYNC_KEY_PREFIX = 'extsync_';

/** A sign-in waits for its sync, so a run starts no further change past this. */
const EXTERNAL_ROLE_SYNC_DEADLINE_MS = 10_000;

/** The one-off event a sync runs for. */
export type ExternalRoleSyncScope =
  | { kind: 'sign-in'; stateValue: string }
  | { kind: 'registration'; registrationId: string }
  | { kind: 'unlink'; identityId: string }
  /** The actor is the same administrator for every user of a run, so the user is part of the event. */
  | { kind: 'sync-now'; runId: string; userId: string };

export interface ExternalRoleSyncInput {
  /** The registration name of the driver that reported, never a value out of its report. */
  provider: string;
  userId: Types.ObjectId;
  actorId: Types.ObjectId;
  /** `undefined` changes nothing; `[]` says the user holds none of the provider's roles. */
  reported: readonly string[] | undefined;
  scope: ExternalRoleSyncScope;
}

export interface ExternalRoleSyncOptions {
  deadlineMs?: number;
  /** Test seam. */
  now?: () => number;
  /** Test seam. */
  dispatcher?: AuthorizationOperationDispatcher;
  /** Test seam. */
  run?: typeof runMembershipChange;
}

export type ExternalRoleSyncResult =
  | { kind: 'skipped'; reason: 'not-role-syncing' | 'no-report' | 'invalid-report' | 'failed' }
  /** `applied` counts every changed membership; `pending` is the part of it whose follow-up work is left to the sweep. */
  | { kind: 'done'; applied: number; pending: number; refused: number; notSettled: number; notStarted: number };

type Counts = Omit<Extract<ExternalRoleSyncResult, { kind: 'done' }>, 'kind'>;

type SyncLogCode =
  | 'operation-pending'
  | 'removal-refused-last-manager'
  | 'addition-refused-role-limit'
  | 'delta-refused-stale'
  | 'role-conflicted'
  | 'delta-refused'
  | 'operation-not-settled'
  | 'report-out-of-bounds'
  | 'sync-failed'
  | 'deadline-reached';

/** Never carries a reported role id, an external id, a token or a plugin's own text. */
interface SyncLogFields {
  provider: string;
  userId?: string;
  roleId?: string;
  action?: MembershipAction;
  reason?: string;
  operationId?: string;
  errorName?: string;
  started?: false;
}

function warn(code: SyncLogCode, fields: SyncLogFields): void {
  createLogger('crowi:service:external-role-sync').warn('external role sync', { code, ...fields });
}

/** A report outside the bounds changes nothing, and this is the only trace it leaves. */
export function warnInvalidExternalRoleReport(provider: string, userId?: Types.ObjectId): void {
  warn('report-out-of-bounds', { provider, ...(userId ? { userId: objectIdHex(userId) } : {}) });
}

/**
 * A key replays its stored result, so it is built from nothing but the event, the Role and the action. It is
 * hashed so that the OAuth state value is never stored on the operation row.
 */
function externalSyncIdempotencyKey(input: { provider: string; scope: ExternalRoleSyncScope; roleId: Types.ObjectId; action: MembershipAction }): string {
  const { provider, scope, roleId, action } = input;
  return `${EXTERNAL_SYNC_KEY_PREFIX}${sha256Hex(canonicalJson({ v: 1, provider, scope, roleId: objectIdHex(roleId), action }))}`;
}

/** Bring the user's memberships of the Roles `provider` owns in line with what it reported. */
export async function syncExternalRoles(crowi: Crowi, input: ExternalRoleSyncInput, options: ExternalRoleSyncOptions = {}): Promise<ExternalRoleSyncResult> {
  const { provider, userId } = input;
  try {
    const now = options.now ?? Date.now;
    const startedAt = now();
    if (!isRoleSyncingProvider(crowi, provider)) return { kind: 'skipped', reason: 'not-role-syncing' };
    const report = normalizeExternalRoles(input.reported);
    if (report.kind === 'absent') return { kind: 'skipped', reason: 'no-report' };
    if (report.kind === 'invalid') {
      warnInvalidExternalRoleReport(provider, userId);
      return { kind: 'skipped', reason: 'invalid-report' };
    }

    const plan = await planExternalRoleSync(crowi, { provider, userId, reported: report.roles });
    for (const roleId of plan.conflicted) warn('role-conflicted', { provider, userId: objectIdHex(userId), roleId });
    const counts: Counts = { applied: 0, pending: 0, refused: 0, notSettled: 0, notStarted: 0 };
    const removals = plan.removals.map((roleId) => new Types.ObjectId(roleId));
    const additions = plan.additions.map((roleId) => new Types.ObjectId(roleId));
    if (removals.length === 0 && additions.length === 0) return { kind: 'done', ...counts };

    const dispatcher = options.dispatcher ?? createAdminAuthorizationDispatcher(crowi);
    const run = options.run ?? runMembershipChange;
    const deadlineMs = options.deadlineMs ?? EXTERNAL_ROLE_SYNC_DEADLINE_MS;
    const step = async (roleId: Types.ObjectId, action: MembershipAction): Promise<void> => {
      if (now() - startedAt > deadlineMs) {
        counts.notStarted++;
        return;
      }
      const idempotencyKey = externalSyncIdempotencyKey({ provider, scope: input.scope, roleId, action });
      const outcome = await run(crowi, { dispatcher, actorId: input.actorId, idempotencyKey }, { action, roleId, userId, externalSyncProvider: provider });
      await recordOutcome(crowi, input, { roleId, action, idempotencyKey }, outcome, counts);
    };

    // Additions that fit go before the removals: a user whose manage permission moves from one Role to another
    // then already holds the new one, so the removal does not look like losing the last manager.
    const room = Math.max(0, MAX_ROLES_PER_USER - plan.held.length);
    for (const roleId of additions.slice(0, room)) await step(roleId, 'add');
    for (const roleId of removals) await step(roleId, 'remove');

    const deferred = additions.slice(room);
    if (deferred.length > 0) {
      const current = (await readUserAuthorizationState(crowi, userId)).roleIds.map(objectIdHex);
      const waiting = deferred.filter((roleId) => !current.includes(objectIdHex(roleId)));
      const freed = Math.max(0, MAX_ROLES_PER_USER - current.length);
      for (const roleId of waiting.slice(0, freed)) await step(roleId, 'add');
      for (const roleId of waiting.slice(freed)) {
        counts.refused++;
        warn('addition-refused-role-limit', { provider, userId: objectIdHex(userId), roleId: objectIdHex(roleId), action: 'add', started: false });
      }
    }

    if (counts.notStarted > 0) warn('deadline-reached', { provider, userId: objectIdHex(userId), reason: String(counts.notStarted) });
    return { kind: 'done', ...counts };
  } catch (err) {
    warn('sync-failed', { provider, userId: objectIdHex(userId), errorName: err instanceof Error ? err.name : typeof err });
    return { kind: 'skipped', reason: 'failed' };
  }
}

/** What a sync of one report would do to one user. Every list holds Role id hex in ascending order. */
export interface ExternalRoleSyncPlan {
  /** The Roles the provider alone owns, with the external ids mapped to each. */
  owned: { roleId: string; externalIds: string[] }[];
  /** The Roles the provider maps that another provider maps too. A sync leaves them alone. */
  conflicted: string[];
  /** The part of `owned` that the report puts the user in. */
  desired: string[];
  /** Every Role the user holds now, owned or not. */
  held: string[];
  additions: string[];
  removals: string[];
  /** The part of `additions` that does not fit under the per-user Role limit, even after the removals. */
  limited: string[];
}

/** The computation of a sync without its effects: it writes nothing and logs nothing. A failed read throws. */
export async function planExternalRoleSync(
  crowi: Crowi,
  input: { provider: string; userId: Types.ObjectId; reported: readonly string[] },
): Promise<ExternalRoleSyncPlan> {
  const { provider, userId } = input;
  if (!isRoleSyncingProvider(crowi, provider)) return { owned: [], conflicted: [], desired: [], held: [], additions: [], removals: [], limited: [] };

  const mappings = await readProviderMappings(crowi, provider);
  const mapped = new Map<string, { roleId: Types.ObjectId; externalIds: string[] }>();
  for (const { roleId, externalId } of mappings) {
    const key = objectIdHex(roleId);
    const entry = mapped.get(key);
    if (entry) entry.externalIds.push(externalId);
    else mapped.set(key, { roleId, externalIds: [externalId] });
  }
  const roles = (
    await readAllActiveRoles(
      crowi,
      [...mapped.values()].map(({ roleId }) => roleId),
    )
  ).filter((role) => role.membership === 'explicit');
  const ownerships = await readRoleOwnerships(
    crowi,
    roles.map((role) => role._id),
  );
  const owned: ExternalRoleSyncPlan['owned'] = [];
  const conflicted: string[] = [];
  for (const { _id } of roles) {
    const roleId = objectIdHex(_id);
    const ownership = ownerships.get(roleId);
    if (ownership?.kind === 'conflicted') conflicted.push(roleId);
    else if (ownership?.kind === 'owned' && ownership.provider === provider) owned.push({ roleId, externalIds: mapped.get(roleId)?.externalIds ?? [] });
  }
  owned.sort((a, b) => comparePrincipalKeys(a.roleId, b.roleId));
  conflicted.sort(comparePrincipalKeys);

  const held = (await readUserAuthorizationState(crowi, userId)).roleIds.map(objectIdHex).sort(comparePrincipalKeys);
  const holds = new Set(held);
  const reported = new Set(input.reported);
  const desired = owned.filter(({ externalIds }) => externalIds.some((id) => reported.has(id))).map(({ roleId }) => roleId);
  const wanted = new Set(desired);
  const removals = owned.map(({ roleId }) => roleId).filter((roleId) => holds.has(roleId) && !wanted.has(roleId));
  const additions = desired.filter((roleId) => !holds.has(roleId));
  const limited = additions.slice(Math.max(0, MAX_ROLES_PER_USER - held.length + removals.length));
  return { owned, conflicted, desired, held, additions, removals, limited };
}

const refusalCodeOf = (failure: string, action: MembershipAction): SyncLogCode => {
  if (failure === 'destructive-confirmation-required' && action === 'remove') return 'removal-refused-last-manager';
  if (failure === 'role-limit-exceeded' && action === 'add') return 'addition-refused-role-limit';
  if (failure === 'actor-generation-stale') return 'delta-refused-stale';
  if (failure === 'role-ownership-conflict') return 'role-conflicted';
  return 'delta-refused';
};

async function recordOutcome(
  crowi: Crowi,
  input: Pick<ExternalRoleSyncInput, 'provider' | 'userId' | 'actorId'>,
  delta: { roleId: Types.ObjectId; action: MembershipAction; idempotencyKey: string },
  outcome: AdminOperationOutcome,
  counts: Counts,
): Promise<void> {
  if (outcome.kind === 'succeeded') {
    counts.applied++;
    return;
  }
  let code: SyncLogCode;
  let reason: string = outcome.kind;
  if (outcome.kind === 'pending') {
    // A raw request is `pending` only after its change has been applied.
    counts.applied++;
    counts.pending++;
    code = 'operation-pending';
  } else if (outcome.kind === 'failed') {
    counts.refused++;
    code = refusalCodeOf(outcome.code, delta.action);
    reason = outcome.code;
  } else {
    counts.notSettled++;
    code = 'operation-not-settled';
  }
  const operationId = ('operationId' in outcome ? outcome.operationId : undefined) ?? (await findOperationId(crowi, input.actorId, delta));
  warn(code, {
    provider: input.provider,
    userId: objectIdHex(input.userId),
    roleId: objectIdHex(delta.roleId),
    action: delta.action,
    reason,
    ...(operationId ? { operationId } : {}),
  });
}

/** For the log only, so a failed lookup is ignored. */
async function findOperationId(
  crowi: Crowi,
  actorId: Types.ObjectId,
  delta: { action: MembershipAction; idempotencyKey: string },
): Promise<string | undefined> {
  try {
    const operation = await readAuthorizationOperationByIdentity(crowi, {
      actorKey: objectIdHex(actorId),
      command: membershipCommandOf(delta.action),
      idempotencyKey: delta.idempotencyKey,
    });
    return operation ? objectIdHex(operation._id) : undefined;
  } catch {
    return undefined;
  }
}
