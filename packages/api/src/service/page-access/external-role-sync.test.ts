import type { Types } from 'mongoose';
import { removeIdentityAndJournal } from 'src/auth/auth-provider-linking';
import type { UserDocument } from 'src/models/user';
import { MAX_ROLES_PER_USER, readUserAuthorizationState } from 'src/models/user-authorization-state';
import {
  binding,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  publishPolicy,
} from 'src/test/authorization-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { ensureAccessPolicyBootstrap } from './access-policy-bootstrap';
import { type AdminOperationContext, type AdminOperationOutcome, createAdminAuthorizationDispatcher, runMembershipChange } from './admin-operations';
import { type ExternalRoleSyncInput, type ExternalRoleSyncOptions, type ExternalRoleSyncScope, syncExternalRoles } from './external-role-sync';

const operations = () => collectionOf('authorizationoperations');
const audits = () => collectionOf('authorizationauditevents');

const warn = jest.fn();
const syncLogs = (): Record<string, unknown>[] => warn.mock.calls.filter(([message]) => message === 'external role sync').map(([, data]) => data);

let user: { _id: Types.ObjectId };
let signIns = 0;
const signIn = (): ExternalRoleSyncScope => ({ kind: 'sign-in', stateValue: `state-${signIns++}` });

/** A dispatcher whose invalidation port works, so an applied change reports `succeeded`. */
const workingDispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });

const sync = (reported: readonly string[] | undefined, options: ExternalRoleSyncOptions = {}, input: Partial<ExternalRoleSyncInput> = {}) =>
  syncExternalRoles(
    crowi,
    { provider: 'fake', userId: user._id, actorId: user._id, reported, scope: signIn(), ...input },
    { dispatcher: workingDispatcher(), ...options },
  );

const done = (counts: Partial<Record<'applied' | 'pending' | 'refused' | 'notSettled' | 'notStarted', number>> = {}) => ({
  kind: 'done',
  applied: 0,
  pending: 0,
  refused: 0,
  notSettled: 0,
  notStarted: 0,
  ...counts,
});

/** A Role mapped to `fake` under each of `externalIds`. */
async function mappedRole(...externalIds: string[]): Promise<Types.ObjectId> {
  const roleId = await makeRole(crowi);
  for (const externalId of externalIds) await insertRoleMapping(roleId, 'fake', externalId);
  return roleId;
}

/** `count` Roles in id order, each mapped to the external id `x-<index>`. */
async function mappedRoles(count: number): Promise<{ roleIds: Types.ObjectId[]; reported: string[] }> {
  const roleIds: Types.ObjectId[] = [];
  const reported: string[] = [];
  for (let i = 0; i < count; i++) {
    reported.push(`x-${i}`);
    roleIds.push(await mappedRole(`x-${i}`));
  }
  return { roleIds, reported };
}

const heldRoles = async (userId = user._id) => (await readUserAuthorizationState(crowi, userId)).roleIds.map(hexOf).sort();
const hexes = (...ids: Types.ObjectId[]) => ids.map(hexOf).sort();

beforeEach(async () => {
  user = await makeUser(crowi);
  useAuthDrivers(crowi, { syncing: ['fake', 'other'], plain: ['plain'] });
  warn.mockClear();
  jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() });
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections(
    'authorizationoperations',
    'authorizationauditevents',
    'roleexternalkeys',
    'userauthorizationstates',
    'rolememberships',
    'pageaccesspolicies',
    'pageaccessgrants',
    'pageaccesssnapshotmanifests',
  );
  await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  await ensureAccessPolicyBootstrap(crowi);
});

describe('what a report changes', () => {
  it('changes nothing without a report, and removes only the owned Roles on an empty one', async () => {
    const owned = await mappedRole('x');
    const manual = await makeRole(crowi);
    await joinRole(crowi, owned, user._id);
    await joinRole(crowi, manual, user._id);

    expect(await sync(undefined)).toEqual({ kind: 'skipped', reason: 'no-report' });
    expect(await operations().countDocuments({})).toBe(0);

    expect(await sync([])).toEqual(done({ applied: 1 }));
    expect(await heldRoles()).toEqual(hexes(manual));
  });

  it('adds and removes to match the report, holding a Role when any one of its external ids is reported', async () => {
    const gained = await mappedRole('gain-a', 'gain-b');
    const lost = await mappedRole('lost');
    const kept = await mappedRole('kept');
    await joinRole(crowi, lost, user._id);
    await joinRole(crowi, kept, user._id);

    expect(await sync(['gain-b', 'kept', 'unmapped'])).toEqual(done({ applied: 2 }));
    expect(await heldRoles()).toEqual(hexes(gained, kept));

    const operationCount = await operations().countDocuments({});
    const auditCount = await audits().countDocuments({});
    expect(await sync(['gain-a', 'kept'])).toEqual(done());
    expect(await operations().countDocuments({})).toBe(operationCount);
    expect(await audits().countDocuments({})).toBe(auditCount);
  });

  it('does nothing for a provider that does not sync roles, and warns about an out-of-bounds report', async () => {
    await mappedRole('x');
    expect(await sync(['x'], {}, { provider: 'plain' })).toEqual({ kind: 'skipped', reason: 'not-role-syncing' });
    expect(await sync(['has space'])).toEqual({ kind: 'skipped', reason: 'invalid-report' });
    expect(syncLogs()).toEqual([{ code: 'report-out-of-bounds', provider: 'fake', userId: hexOf(user._id) }]);
    expect(await operations().countDocuments({})).toBe(0);
  });

  it('leaves the Roles of another provider alone, whatever ids a report names', async () => {
    const owned = await mappedRole('x');
    expect(await sync(['x'], {}, { provider: 'other' })).toEqual(done());
    expect(await heldRoles()).toEqual([]);

    await joinRole(crowi, owned, user._id);
    expect(await sync([], {}, { provider: 'other' })).toEqual(done());
    expect(await heldRoles()).toEqual(hexes(owned));
  });

  it('leaves a Role two providers claim, until one mapping is removed', async () => {
    const contested = await mappedRole('x');
    await insertRoleMapping(contested, 'other', 'y');

    expect(await sync(['x'])).toEqual(done());
    expect(await sync(['y'], {}, { provider: 'other' })).toEqual(done());
    expect(await heldRoles()).toEqual([]);
    expect(syncLogs().map((log) => [log.code, log.roleId])).toEqual([
      ['role-conflicted', hexOf(contested)],
      ['role-conflicted', hexOf(contested)],
    ]);

    await collectionOf('roleexternalkeys').deleteMany({ provider: 'other' });
    expect(await sync(['x'])).toEqual(done({ applied: 1 }));
    expect(await heldRoles()).toEqual(hexes(contested));
  });
});

describe('managers and the Role cap', () => {
  /** Two Roles that both manage one policy, which nobody else manages. */
  async function twoManagingRoles() {
    const a = await mappedRole('x');
    const b = await mappedRole('y');
    const reader = await makeUser(crowi);
    await publishPolicy(crowi, [binding('role', a, 'manage'), binding('role', b, 'manage'), binding('user', reader._id, 'read')]);
    return { a, b };
  }

  it('moves the only manager from one Role to another without a confirmation, adding before removing', async () => {
    const { a, b } = await twoManagingRoles();
    await joinRole(crowi, a, user._id);
    const run = jest.fn(runMembershipChange);

    expect(await sync(['y'], { run })).toEqual(done({ applied: 2 }));
    expect(run.mock.calls.map(([, , request]) => [request.action, hexOf(request.roleId)])).toEqual([
      ['add', hexOf(b)],
      ['remove', hexOf(a)],
    ]);
    expect(await heldRoles()).toEqual(hexes(b));
  });

  it('refuses the removal that would leave a policy without a manager', async () => {
    const { a, b } = await twoManagingRoles();
    await joinRole(crowi, a, user._id);
    await joinRole(crowi, b, user._id);
    // Removals run in id order, so the later id is the one left as the last manager.
    const [, second] = [a, b].sort((l, r) => hexOf(l).localeCompare(hexOf(r)));

    expect(await sync([])).toEqual(done({ applied: 1, refused: 1 }));
    expect(await heldRoles()).toEqual(hexes(second));
    expect(syncLogs()).toMatchObject([{ code: 'removal-refused-last-manager', roleId: hexOf(second), action: 'remove' }]);
  });

  it('starts no addition that does not fit, and adds into the room a removal frees', async () => {
    const lost = await mappedRole('lost');
    const first = await mappedRole('new-1');
    const second = await mappedRole('new-2');
    const filler = Array.from({ length: MAX_ROLES_PER_USER - 1 }, () => newId());
    await collectionOf('userauthorizationstates').insertOne({
      userId: user._id,
      generation: 1,
      roleIds: [...filler, lost],
      claims: [],
      roleIdsReceipt: null,
    });

    expect(await sync(['new-1', 'new-2'])).toEqual(done({ applied: 2, refused: 1 }));
    const held = await heldRoles();
    expect(held).toContain(hexOf(first));
    expect(held).not.toContain(hexOf(second));
    expect(held).not.toContain(hexOf(lost));
    expect(await operations().countDocuments({})).toBe(2);
    expect(syncLogs()).toEqual([
      { code: 'addition-refused-role-limit', provider: 'fake', userId: hexOf(user._id), roleId: hexOf(second), action: 'add', started: false },
    ]);
  });
});

describe('outcomes', () => {
  it('counts an unsettled change apart, a pending one as applied, and carries on', async () => {
    const { roleIds, reported } = await mappedRoles(5);
    const busyId = hexOf(newId());
    const pendingId = hexOf(newId());
    const storedId = newId();
    const outcomes: AdminOperationOutcome[] = [
      { kind: 'busy', operationId: busyId, retryAt: new Date().toISOString() },
      { kind: 'internal-error' },
      { kind: 'idempotency-conflict' },
      { kind: 'invalid-request' },
      { kind: 'pending', operationId: pendingId },
    ];
    const run = jest.fn(async (_crowi: unknown, context: AdminOperationContext) => {
      const outcome = outcomes.shift() as AdminOperationOutcome;
      // The stored row is the only place an `internal-error` can learn its operation id from.
      if (outcome.kind === 'internal-error') {
        await operations().insertOne({
          _id: storedId,
          actorKey: hexOf(context.actorId),
          command: 'admin.roles.members.add',
          idempotencyKey: context.idempotencyKey,
        });
      }
      return outcome;
    });

    expect(await sync(reported, { run })).toEqual(done({ applied: 1, pending: 1, notSettled: 4 }));
    expect(run).toHaveBeenCalledTimes(roleIds.length);
    expect(syncLogs().map(({ code, reason, operationId }) => ({ code, reason, operationId }))).toEqual([
      { code: 'operation-not-settled', reason: 'busy', operationId: busyId },
      { code: 'operation-not-settled', reason: 'internal-error', operationId: hexOf(storedId) },
      { code: 'operation-not-settled', reason: 'idempotency-conflict', operationId: undefined },
      { code: 'operation-not-settled', reason: 'invalid-request', operationId: undefined },
      { code: 'operation-pending', reason: 'pending', operationId: pendingId },
    ]);
  });

  it('logs each refusal by its code, with nothing from the report, and carries on', async () => {
    const lost = await mappedRole('secret-external-id-lost');
    await joinRole(crowi, lost, user._id);
    const { reported } = await mappedRoles(3);
    const refusal = (code: string): AdminOperationOutcome => ({ kind: 'failed', code, replay: false, operationId: hexOf(newId()) });
    const additions = ['role-limit-exceeded', 'actor-generation-stale', 'role-inactive'];
    const run = jest.fn(async (_crowi: unknown, _context: unknown, request: { action: 'add' | 'remove' }) =>
      refusal(request.action === 'remove' ? 'destructive-confirmation-required' : (additions.shift() as string)),
    );

    expect(await sync(reported, { run })).toEqual(done({ refused: 4 }));
    expect(syncLogs().map(({ code, reason }) => [code, reason])).toEqual([
      ['addition-refused-role-limit', 'role-limit-exceeded'],
      ['delta-refused-stale', 'actor-generation-stale'],
      ['delta-refused', 'role-inactive'],
      ['removal-refused-last-manager', 'destructive-confirmation-required'],
    ]);
    for (const log of syncLogs()) expect(Object.keys(log).sort()).toEqual(['action', 'code', 'operationId', 'provider', 'reason', 'roleId', 'userId']);
    expect(JSON.stringify(syncLogs())).not.toMatch(/secret-external-id|x-\d/);
    expect(await heldRoles()).toEqual(hexes(lost));
  });

  it('applies the change and its audit row when only the disconnect is left pending', async () => {
    const roleId = await mappedRole('x');
    const runtime = crowi.authorizationInvalidation;
    crowi.authorizationInvalidation = null;
    try {
      expect(await syncExternalRoles(crowi, { provider: 'fake', userId: user._id, actorId: user._id, reported: ['x'], scope: signIn() })).toEqual(
        done({ applied: 1, pending: 1 }),
      );
    } finally {
      crowi.authorizationInvalidation = runtime;
    }
    expect(await heldRoles()).toEqual(hexes(roleId));
    expect(await audits().find({}).toArray()).toMatchObject([{ kind: 'membership.add', detail: 'external-sync-fake' }]);
    expect(syncLogs()).toMatchObject([{ code: 'operation-pending', operationId: expect.any(String) }]);
  });

  it('writes one audit row per change, by the actor and marked with the provider, and none for a refusal', async () => {
    const gained = await mappedRole('gain');
    const lost = await mappedRole('lost');
    await joinRole(crowi, lost, user._id);
    const actor = await makeUser(crowi);

    expect(await sync(['gain'], {}, { actorId: actor._id })).toEqual(done({ applied: 2 }));
    const rows = await audits().find({}).sort({ _id: 1 }).toArray();
    expect(
      rows.map((row) => ({
        kind: row.kind,
        actorId: String(row.actorId),
        detail: row.detail,
        roleId: String(row.target.roleId),
        userId: String(row.target.userId),
      })),
    ).toEqual([
      { kind: 'membership.add', actorId: hexOf(actor._id), detail: 'external-sync-fake', roleId: hexOf(gained), userId: hexOf(user._id) },
      { kind: 'membership.remove', actorId: hexOf(actor._id), detail: 'external-sync-fake', roleId: hexOf(lost), userId: hexOf(user._id) },
    ]);

    // The only manager of a policy: the removal is refused.
    await publishPolicy(crowi, [binding('role', gained, 'manage')]);
    expect(await sync([])).toEqual(done({ refused: 1 }));
    expect(await audits().countDocuments({})).toBe(2);
  });

  it('swallows a failure, logging only the error name', async () => {
    await mappedRole('x');
    const failure = failQueriesOf('RoleExternalKey');
    try {
      expect(await sync(['x'])).toEqual({ kind: 'skipped', reason: 'failed' });
    } finally {
      failure.restore();
    }
    expect(syncLogs()).toEqual([{ code: 'sync-failed', provider: 'fake', userId: hexOf(user._id), errorName: expect.any(String) }]);
  });

  it('starts no further change past the deadline', async () => {
    const { reported } = await mappedRoles(3);
    let clock = 0;
    const run: typeof runMembershipChange = async (...args) => {
      const outcome = await runMembershipChange(...args);
      clock += 20_000;
      return outcome;
    };

    expect(await sync(reported, { run, now: () => clock })).toEqual(done({ applied: 1, notStarted: 2 }));
    expect(await heldRoles()).toHaveLength(1);
    expect(syncLogs()).toEqual([{ code: 'deadline-reached', provider: 'fake', userId: hexOf(user._id), reason: '2' }]);
  });
});

describe('idempotency', () => {
  it('replays a run of the same event instead of applying it again', async () => {
    const roleId = await mappedRole('x');
    const scope = signIn();
    await sync(['x'], {}, { scope });
    await sync([]);
    const operationCount = await operations().countDocuments({});

    await sync(['x'], {}, { scope });
    expect(await heldRoles()).toEqual([]);
    expect(await operations().countDocuments({})).toBe(operationCount);

    await sync(['x']);
    expect(await heldRoles()).toEqual(hexes(roleId));
  });

  it('removes the Role again after the account is linked and unlinked a second time', async () => {
    const roleId = await mappedRole('x');
    const UserIdentity = crowi.model('UserIdentity');
    const document = (await crowi.model('User').findById(user._id)) as UserDocument;

    for (const round of [1, 2]) {
      await UserIdentity.create({ userId: user._id, provider: 'fake', providerUserId: `relink-${hexOf(user._id)}` });
      await sync(['x']);
      expect(await heldRoles()).toEqual(hexes(roleId));

      expect(await removeIdentityAndJournal(crowi, document, 'fake')).toEqual({ removed: true });
      expect({ round, held: await heldRoles() }).toEqual({ round, held: [] });
    }
  });
});
