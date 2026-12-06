import mongoose, { type Types } from 'mongoose';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import {
  AUTHORIZATION_OPERATION_LEASE_MS,
  mintRecoveryMaintenanceCapability,
  findExpiredPendingOperations,
  markRecoveryRequired,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  reclaimExpiredLease,
  recordProgress,
  renewLease,
  terminalize,
} from 'src/models/authorization-operation';
import { swapHead } from 'src/models/page-access-policy';
import { addRoleMembership, removeRoleMembership } from 'src/models/role-membership';
import { assessManagerLoss, compareAndSetClaims, compareAndSetRoleIds, readUserAuthorizationState } from 'src/models/user-authorization-state';
import { findReachableRevision, findReachableRevisions } from 'src/service/page-access/revision-reachability';
import { loadRawPageVersionEvidence } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  insertRawPage,
  makeRole,
  makeUser,
  newId,
  publishPolicy,
} from 'src/test/authorization-fixtures';
import {
  beginInput,
  type Created,
  created,
  createRecordingPorts,
  dispatcherWith,
  expireLease,
  FINGERPRINT,
  fingerprintOf,
  intentWith,
} from 'src/test/authorization-operation-fixtures';
import { creationFor, enableArmsForTest, resetArmsForTest, updatePageForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import {
  AUTHORIZATION_OPERATION_KINDS,
  type AuthorizationOperationResumer,
  AuthorizationSweepCursorError,
  type AuthorizationSweepCursorV1,
  advanceOperationProgress,
  type BeginAuthorizationOperationResult,
  beginAuthorizationOperation,
  completeAuthorizationOperation,
  completeOperationWithReceipt,
  completeRepairedOperation,
  createDefaultAuthorizationPorts,
  parseCommonIntent,
  parsePlanContext,
  createDefaultResumerMap,
  createOperationHandle,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  freshSweepCursor,
  inspectPolicyIntentEvidence,
  readOperationProgress,
  reclaimAuthorizationOperation,
  renewAuthorizationOperation,
  runActorStateStep,
  runAuditObligation,
  runInvalidationObligation,
  runPolicyHeadStep,
  settleOperationFromEvidence,
  sweepAuthorizationOperations,
  validateSweepCursor,
} from './authorization-operations';
import { setPageAccessTransition } from './page-transition';
import { createPageTransitionResumer } from './page-transition-resumer';
import { validatePageAccessBindings } from './policy-bindings';

const operations = () => collectionOf('authorizationoperations');

type Resumed = Extract<BeginAuthorizationOperationResult, { kind: 'resume' }>;

const NOT_CLOCK = [
  'nextTick',
  'setImmediate',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'queueMicrotask',
  'performance',
  'hrtime',
] as const;

describe('authorization operations', () => {
  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await clearCollections('authorizationoperations');
  });

  describe('begin, busy, replay and conflict', () => {
    it('F-0 の expired busy + required は再開しない、flag / token / lease 不変、通常 pending は再開可能', async () => {
      // A flagged operation whose lease expired: a resend of the same request reports busy and changes nothing.
      const flaggedInput = beginInput();
      const flagged = created(await beginAuthorizationOperation(crowi, flaggedInput));
      expect(await markRecoveryRequired(crowi, { id: flagged.operation._id, token: flagged.token, code: 'corrupt-evidence' })).toBe('marked');
      await expireLease(operations(), flagged.operation._id);
      const before = await operations().findOne({ _id: flagged.operation._id });
      const resend = await beginAuthorizationOperation(crowi, { ...flaggedInput, owner: 'owner-b' });
      expect(resend).toMatchObject({ kind: 'busy', operationId: flagged.operation._id });
      expect(await operations().findOne({ _id: flagged.operation._id })).toEqual(before);
      expect(before?.lease?.token).toBe(flagged.token);

      // The explicit reclaim still takes it over: that is how a person resumes it once the cause is fixed.
      expect(await reclaimAuthorizationOperation(crowi, flagged.operation._id, 'owner-c')).toMatchObject({ kind: 'ok' });

      // An ordinary pending operation whose lease expired is resumed by the same resend.
      const plainInput = beginInput();
      const plain = created(await beginAuthorizationOperation(crowi, plainInput));
      await expireLease(operations(), plain.operation._id);
      const resumed = await beginAuthorizationOperation(crowi, { ...plainInput, owner: 'owner-b' });
      expect(resumed).toMatchObject({ kind: 'resume' });
      expect((resumed as { token: string }).token).not.toBe(plain.token);
    });

    it('uses the semantic begin and reclaim model results to return busy without a foreign token and resume one caller after expiry', async () => {
      const input = beginInput();
      const first = created(await beginAuthorizationOperation(crowi, input));
      expect(first.token).toMatch(/^[0-9a-f]{32}$/);
      expect(first.operation.state).toBe('pending');
      expect(first.operation.lease?.owner).toBe('owner-a');

      // A live duplicate is busy: no token, no operation document, only where and when to retry.
      const second = await beginAuthorizationOperation(crowi, { ...input, owner: 'owner-b' });
      expect(second.kind).toBe('busy');
      expect(Object.keys(second).sort()).toEqual(['kind', 'operationId', 'retryAt']);
      expect(JSON.stringify(second)).not.toContain(first.token);
      expect((second as { operationId: Types.ObjectId }).operationId.equals(first.operation._id)).toBe(true);

      // Once the lease expired, exactly one of two racing callers resumes it; the other is busy and holds no token.
      await expireLease(operations(), first.operation._id);
      const [c, d] = await Promise.all([
        beginAuthorizationOperation(crowi, { ...input, owner: 'owner-c' }),
        beginAuthorizationOperation(crowi, { ...input, owner: 'owner-d' }),
      ]);
      expect([c.kind, d.kind].sort()).toEqual(['busy', 'resume']);
      const winner = (c.kind === 'resume' ? c : d) as Resumed;
      const loser = c.kind === 'resume' ? d : c;
      expect(winner.token).not.toBe(first.token);
      expect(['owner-c', 'owner-d']).toContain(winner.operation.lease?.owner);
      expect(winner.operation.lease?.token).toBe(winner.token);
      expect(JSON.stringify(loser)).not.toContain(winner.token);

      // The former holder cannot act any more.
      expect(await renewAuthorizationOperation(crowi, first.operation._id, first.token)).toBe('lease-lost');
      expect(await renewAuthorizationOperation(crowi, first.operation._id, winner.token)).toBe('ok');

      // A finished operation replays its stored result to the same request, and a different request conflicts.
      expect(await terminalize(crowi, { id: first.operation._id, token: winner.token, result: { kind: 'applied', detail: 1 } })).toBe('terminalized');
      const replay = await beginAuthorizationOperation(crowi, input);
      expect(replay).toEqual({ kind: 'replay', state: 'succeeded', result: { kind: 'applied', detail: 1 } });
      const conflict = await beginAuthorizationOperation(crowi, { ...input, requestFingerprint: fingerprintOf('a') });
      expect(conflict).toEqual({ kind: 'idempotency-conflict' });
      // The conflict changed nothing.
      expect((await operations().findOne({ _id: first.operation._id }))?.state).toBe('succeeded');
    });

    it('classifies a concurrent begin loser as busy or replay after the unique upsert returns E11000 and bounds the missing-row retry to one', async () => {
      const input = beginInput();
      const results = await Promise.all(Array.from({ length: 12 }, (_, i) => beginAuthorizationOperation(crowi, { ...input, owner: `racer-${i}` })));
      expect(results.filter((r) => r.kind === 'created')).toHaveLength(1);
      expect(results.filter((r) => r.kind === 'busy')).toHaveLength(11);
      expect(await operations().countDocuments({ actorKey: input.actorKey, command: input.command, idempotencyKey: input.idempotencyKey })).toBe(1);

      const winner = results.find((r) => r.kind === 'created') as Created;
      await terminalize(crowi, { id: winner.operation._id, token: winner.token, result: { kind: 'applied' } });
      const late = await Promise.all(Array.from({ length: 4 }, () => beginAuthorizationOperation(crowi, input)));
      expect(late.every((r) => r.kind === 'replay')).toBe(true);

      // A driver duplicate-key error is a lost race, classified by reading the winner from the primary.
      const collection = mongoose.model('AuthorizationOperation').collection;
      const busyInput = beginInput();
      const existing = created(await beginAuthorizationOperation(crowi, busyInput));
      const duplicate = () =>
        Object.assign(
          new Error('E11000 duplicate key error collection: secret-db.authorizationoperations index: actorKey_1 dup key: { actorKey: "user:secret" }'),
          { code: 11000 },
        );
      const realUpdateOne = collection.updateOne.bind(collection);
      // Only the accepting upsert collides; the reclaim that follows a busy answer is an ordinary update.
      const updateSpy = jest.spyOn(collection, 'updateOne').mockImplementation((async (...args: Parameters<typeof realUpdateOne>) => {
        if ((args[1] as Record<string, unknown>)?.$setOnInsert) throw duplicate();
        return realUpdateOne(...args);
      }) as never);
      const lost = await beginAuthorizationOperation(crowi, { ...busyInput, owner: 'loser' });
      expect(lost.kind).toBe('busy');
      expect((lost as { operationId: Types.ObjectId }).operationId.equals(existing.operation._id)).toBe(true);
      const upserts = () => updateSpy.mock.calls.filter((call) => (call[1] as Record<string, unknown>)?.$setOnInsert).length;
      expect(upserts()).toBe(1);

      // The winner is not readable and the upsert keeps colliding: one more attempt, then a sanitized operational error.
      updateSpy.mockClear();
      let thrown: unknown;
      try {
        await beginAuthorizationOperation(crowi, beginInput());
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AuthorizationModelOperationalError);
      expect(upserts()).toBe(2);
      expect(`${(thrown as Error).message} ${JSON.stringify(thrown)} ${(thrown as Error).stack}`).not.toMatch(/secret|E11000|duplicate key/);
    });

    it('reuses the durable revision expected versions targets and descriptors instead of request replay values', async () => {
      const original = intentWith({ policy: { policyId: hexOf(newId()), policyRevision: hexOf(newId()), expectedHeadRevision: null }, target: ['a', 'b'] });
      const input = beginInput({ intent: original });
      const first = created(await beginAuthorizationOperation(crowi, input));

      // The resend carries a different intent (a request body that changed). It is never stored, and never executed.
      await expireLease(operations(), first.operation._id);
      const changed = intentWith({ policy: { policyId: hexOf(newId()), policyRevision: hexOf(newId()), expectedHeadRevision: hexOf(newId()) }, target: ['z'] });
      const resumed = await beginAuthorizationOperation(crowi, { ...input, intent: changed, owner: 'owner-b' });
      expect(resumed.kind).toBe('resume');
      expect((resumed as Resumed).operation.intent).toEqual(original);
      expect((await operations().findOne({ _id: first.operation._id }))?.intent).toEqual(original);

      // A malformed envelope is refused before anything is written.
      const tooDeep = { a: { b: { c: { d: { e: 1 } } } } };
      expect(await beginAuthorizationOperation(crowi, beginInput({ intent: tooDeep }))).toEqual({ kind: 'invalid-envelope', code: 'envelope-depth' });
      expect(await beginAuthorizationOperation(crowi, beginInput({ intent: { list: Array.from({ length: 4097 }, (_, i) => i) } }))).toEqual({
        kind: 'invalid-envelope',
        code: 'envelope-array-size',
      });
      expect(await beginAuthorizationOperation(crowi, beginInput({ intent: { $where: 'x' } }))).toEqual({ kind: 'invalid-envelope', code: 'envelope-key' });
      expect(await beginAuthorizationOperation(crowi, beginInput({ intent: { big: 'x'.repeat(1024 * 1024) } }))).toEqual({
        kind: 'invalid-envelope',
        code: 'envelope-size',
      });
      expect(await beginAuthorizationOperation(crowi, beginInput({ kind: 'made-up-kind' }))).toEqual({ kind: 'invalid-envelope', code: 'unknown-kind' });
      expect(await beginAuthorizationOperation(crowi, beginInput({ requestFingerprint: 'nope' }))).toEqual({
        kind: 'invalid-envelope',
        code: 'request-fingerprint',
      });
      expect(await operations().countDocuments({})).toBe(1);
    });
  });

  describe('lease', () => {
    it('reclaims with a fresh token and fences renew progress and terminal writes from the former holder', async () => {
      const first = created(await beginAuthorizationOperation(crowi, beginInput()));
      const id = first.operation._id;
      expect(await recordProgress(crowi, { id, token: first.token, progress: { firstDurableStep: true, step: 1 } })).toBe('recorded');

      await expireLease(operations(), id);
      const reclaimed = await reclaimAuthorizationOperation(crowi, id, 'owner-b');
      expect(reclaimed.kind).toBe('ok');
      if (reclaimed.kind !== 'ok') return;
      expect(reclaimed.token).not.toBe(first.token);
      expect(reclaimed.operation.lease?.owner).toBe('owner-b');
      // The progress survived the reclaim.
      expect(reclaimed.operation.progress).toMatchObject({ firstDurableStep: true, step: 1 });

      // Every write of the former token is refused: renew, progress, recovery flag, terminal result.
      expect(await renewLease(crowi, { id, token: first.token })).toBe('lease-lost');
      expect(await recordProgress(crowi, { id, token: first.token, progress: { step: 2 } })).toBe('lease-lost');
      expect(await markRecoveryRequired(crowi, { id, token: first.token, code: 'x' })).toBe('lease-lost');
      expect(await terminalize(crowi, { id, token: first.token, result: { kind: 'applied' } })).toBe('lease-lost');
      expect(await operations().findOne({ _id: id })).toMatchObject({ state: 'pending', progress: { step: 1 } });

      // The new holder's writes go through, and a live lease cannot be reclaimed again.
      expect(await recordProgress(crowi, { id, token: reclaimed.token, progress: { step: 3 } })).toBe('recorded');
      expect(await reclaimAuthorizationOperation(crowi, id, 'owner-c')).toEqual({ kind: 'not-reclaimable' });
    });

    it('stores the begin owner and atomically replaces owner token and until on reclaim before resuming with the current owner', async () => {
      const first = created(await beginAuthorizationOperation(crowi, beginInput({ owner: 'owner-a' })));
      const id = first.operation._id;
      expect((await operations().findOne({ _id: id }))?.lease.owner).toBe('owner-a');

      await expireLease(operations(), id);
      const before = await operations().findOne({ _id: id });
      const result = await reclaimExpiredLease(crowi, { id, owner: 'owner-b' });
      expect(result).toMatchObject({ kind: 'reclaimed', owner: 'owner-b' });
      const after = await operations().findOne({ _id: id });
      // Owner, token and expiry moved together in one update.
      expect(after?.lease.owner).toBe('owner-b');
      expect(after?.lease.token).toBe((result as { token: string }).token);
      expect(after?.lease.token).not.toBe(before?.lease.token);
      const serverNow = await readPrimaryServerTime(crowi);
      expect(after?.lease.until.getTime()).toBeGreaterThan(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS - 5000);
      expect(after?.lease.until.getTime()).toBeLessThanOrEqual(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS + 1000);

      // The resumed operation document reflects the current owner, not the one it began with.
      await expireLease(operations(), id);
      const resumed = await beginAuthorizationOperation(crowi, {
        ...beginInput(),
        ...(await operations()
          .findOne({ _id: id, state: 'pending' })
          .then((d) => ({ actorKey: d?.actorKey, command: d?.command, idempotencyKey: d?.idempotencyKey }))),
        owner: 'owner-c',
      });
      expect(resumed.kind).toBe('resume');
      expect((resumed as Resumed).operation.lease?.owner).toBe('owner-c');
    });

    it('lets exactly one expired-holder renew or reclaim win at the database clock boundary', async () => {
      let raced = 0;
      let winners = 0;
      for (let i = 0; i < 25; i++) {
        const first = created(await beginAuthorizationOperation(crowi, beginInput()));
        const id = first.operation._id;
        const serverNow = await readPrimaryServerTime(crowi);
        // Expire a few milliseconds ahead of "now" so the race straddles the boundary.
        await operations().updateOne({ _id: id }, { $set: { 'lease.until': new Date(serverNow.getTime() + 8) } });
        const [renewed, reclaimed] = await Promise.all([renewLease(crowi, { id, token: first.token }), reclaimExpiredLease(crowi, { id, owner: 'thief' })]);
        const wins = Number(renewed === 'renewed') + Number(reclaimed.kind === 'reclaimed');
        // Never both: the renew needs the lease unexpired, the reclaim needs it expired.
        expect(wins).toBeLessThanOrEqual(1);
        raced += 1;
        winners += wins;
      }
      expect(raced).toBe(25);
      expect(winners).toBeGreaterThan(0);
    });

    it('rejects semantic recordProgress terminalize and markRecoveryRequired calls after expiry and renews from database now', async () => {
      const first = created(await beginAuthorizationOperation(crowi, beginInput()));
      const id = first.operation._id;
      const serverNow = await readPrimaryServerTime(crowi);

      // A live lease renews to about "database now + 30 s", whatever the application clock says.
      expect(await renewLease(crowi, { id, token: first.token })).toBe('renewed');
      const renewed = await operations().findOne({ _id: id });
      expect(renewed?.lease.until.getTime()).toBeGreaterThan(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS - 3000);

      await expireLease(operations(), id);
      expect(await renewLease(crowi, { id, token: first.token })).toBe('lease-lost');
      expect(await recordProgress(crowi, { id, token: first.token, progress: { firstDurableStep: true } })).toBe('lease-lost');
      expect(await terminalize(crowi, { id, token: first.token, result: { kind: 'applied' } })).toBe('lease-lost');
      expect(await markRecoveryRequired(crowi, { id, token: first.token, code: 'x' })).toBe('lease-lost');
      // Nothing was written by any of them.
      expect(await operations().findOne({ _id: id })).toMatchObject({ state: 'pending', progress: { firstDurableStep: false }, result: null });
    });

    it('stamps an expired-sentinel insert from database now before returning created and returns busy if another holder reclaims first', async () => {
      const input = beginInput();
      const collection = mongoose.model('AuthorizationOperation').collection;
      const original = collection.updateOne.bind(collection);
      let calls = 0;
      jest.spyOn(collection, 'updateOne').mockImplementation((async (...args: Parameters<typeof original>) => {
        calls += 1;
        const result = await original(...args);
        // Between the insert (with its expired sentinel lease) and the stamp, another holder reclaims the row.
        if (calls === 1 && result.upsertedCount === 1) await reclaimExpiredLease(crowi, { id: result.upsertedId as Types.ObjectId, owner: 'thief' });
        return result;
      }) as never);

      const outcome = await beginAuthorizationOperation(crowi, input);
      expect(outcome.kind).toBe('busy');
      const row = await operations().findOne({ actorKey: input.actorKey, command: input.command, idempotencyKey: input.idempotencyKey });
      expect(row?.lease.owner).toBe('thief');
      jest.restoreAllMocks();

      // Without interference the stamp is the database clock, not the sentinel and not the application clock.
      const fresh = created(await beginAuthorizationOperation(crowi, beginInput()));
      const serverNow = await readPrimaryServerTime(crowi);
      const until = (await operations().findOne({ _id: fresh.operation._id }))?.lease.until as Date;
      expect(until.getTime()).toBeGreaterThan(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS - 3000);
      expect(until.getTime()).toBeLessThanOrEqual(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS + 1000);
    });

    it('survives an application clock forty seconds behind MongoDB and selects each sweep pass from primary hello localTime', async () => {
      const first = created(await beginAuthorizationOperation(crowi, beginInput({ kind: 'role-write' })));
      await expireLease(operations(), first.operation._id, 5000);
      const realNow = Date.now();

      jest.useFakeTimers({ now: realNow - 40_000, doNotFake: [...NOT_CLOCK] });
      try {
        const appNow = new Date();
        expect(realNow - appNow.getTime()).toBeGreaterThan(35_000);

        // The primary's clock, not the application's, is what the sweep takes as "now".
        const serverNow = await readPrimaryServerTime(crowi);
        expect(Math.abs(serverNow.getTime() - realNow)).toBeLessThan(5000);
        const bySkewedClock = await findExpiredPendingOperations(crowi, { after: null, limit: 10, now: appNow });
        const byServerClock = await findExpiredPendingOperations(crowi, { after: null, limit: 10, now: serverNow });
        expect(bySkewedClock.items).toHaveLength(0);
        expect(byServerClock.items.map((op) => String(op._id))).toEqual([String(first.operation._id)]);

        // A begin under the skewed clock still leases against the database clock: it neither expires at once nor lasts 40 s longer.
        const fresh = created(await beginAuthorizationOperation(crowi, beginInput()));
        const until = (await operations().findOne({ _id: fresh.operation._id }))?.lease.until as Date;
        expect(until.getTime()).toBeGreaterThan(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS - 3000);
        expect(until.getTime()).toBeLessThan(serverNow.getTime() + AUTHORIZATION_OPERATION_LEASE_MS + 3000);

        // A whole sweep selects the expired operation by the same clock.
        const dispatcher = dispatcherWith(crowi);
        const sweep = await sweepAuthorizationOperations(crowi, dispatcher);
        expect(sweep.issues).toEqual([{ code: 'resumer-not-registered', operationId: String(first.operation._id) }]);
      } finally {
        jest.useRealTimers();
      }
    });

    it('fails invalid intent during resume and replays terminal failure instead of returning busy for the same key', async () => {
      // An intent without an audit descriptor is not executable by anyone.
      const input = beginInput({ intent: { invalidation: { kind: 'actor', userId: hexOf(newId()) } } });
      const first = created(await beginAuthorizationOperation(crowi, input));
      await expireLease(operations(), first.operation._id);

      const resumed = await beginAuthorizationOperation(crowi, { ...input, owner: 'owner-b' });
      expect(resumed.kind).toBe('resume');
      const { operation, token } = resumed as Resumed;
      expect(await failAuthorizationOperationInvalidIntent(crowi, operation, token, 'audit-descriptor-missing')).toBe('failed');
      const stored = await operations().findOne({ _id: operation._id });
      expect(stored).toMatchObject({
        state: 'failed',
        lease: null,
        result: { kind: 'failed', failure: { kind: 'invalid-intent', code: 'audit-descriptor-missing' } },
      });
      expect(stored?.finishedAt).toBeInstanceOf(Date);

      // The same key's next begin is the stored failure, not a wait.
      expect(await beginAuthorizationOperation(crowi, input)).toEqual({
        kind: 'replay',
        state: 'failed',
        result: { kind: 'failed', failure: { kind: 'invalid-intent', code: 'audit-descriptor-missing' } },
      });
      // A holder with the expired token cannot fail it again.
      expect(await failAuthorizationOperationInvalidIntent(crowi, operation, first.token, 'x')).toBe('lease-lost');
    });
  });

  describe('failing before start and after a conflict', () => {
    it('fails a created operation as before-start only while its permit is unspent and no evidence exists', async () => {
      const input = beginInput();
      const first = created(await beginAuthorizationOperation(crowi, input));
      const absent = async () => ({ kind: 'absent' as const });
      const applied = async () => ({ kind: 'applied-current' as const });

      // Evidence of a durable step: the operation must be resumed, not failed.
      expect(await failAuthorizationOperationBeforeStart(crowi, first.operation, first.token, first.freshStartPermit, applied, { code: 'x' })).toBe(
        'must-resume',
      );
      expect((await operations().findOne({ _id: first.operation._id }))?.state).toBe('pending');
      // A spent permit likewise: the domain compare-and-set may have taken effect.
      const { consumeFreshStartPermit } = await import('./authorization-operations');
      consumeFreshStartPermit(first.freshStartPermit);
      expect(await failAuthorizationOperationBeforeStart(crowi, first.operation, first.token, first.freshStartPermit, absent, { code: 'x' })).toBe(
        'must-resume',
      );

      const second = created(await beginAuthorizationOperation(crowi, beginInput()));
      expect(await failAuthorizationOperationBeforeStart(crowi, second.operation, second.token, second.freshStartPermit, absent, { code: 'busy' })).toBe(
        'failed',
      );
      expect(await operations().findOne({ _id: second.operation._id })).toMatchObject({
        state: 'failed',
        result: { kind: 'failed', failure: { kind: 'before-start', code: 'busy' } },
      });

      // After a conflict: nothing applied (or only a prepared snapshot) may be failed; anything applied must resume.
      const third = created(await beginAuthorizationOperation(crowi, beginInput()));
      expect(await failAuthorizationOperationAfterConflict(crowi, third.operation._id, third.token, applied, { code: 'x' })).toBe('must-resume');
      const prepared = async () => ({ kind: 'prepared-only' as const });
      expect(await failAuthorizationOperationAfterConflict(crowi, third.operation._id, third.token, prepared, { code: 'stale' })).toBe('failed');
      expect(await operations().findOne({ _id: third.operation._id })).toMatchObject({
        state: 'failed',
        result: { failure: { kind: 'conflict', code: 'stale' } },
      });
    });
  });

  describe('dispatcher', () => {
    it('fills every known kind including recovery-repair with the exhaustive resumer-not-registered default and preserves every field including the lease for an unknown kind', async () => {
      expect([...AUTHORIZATION_OPERATION_KINDS].sort()).toEqual([
        'claim-change',
        'membership-change',
        'page-transition',
        'policy-edit',
        'recovery-repair',
        'role-delete',
        'role-write',
      ]);
      const map = createDefaultResumerMap();
      expect(Object.keys(map).sort()).toEqual([...AUTHORIZATION_OPERATION_KINDS].sort());
      const dispatcher = dispatcherWith(crowi);

      for (const kind of AUTHORIZATION_OPERATION_KINDS) {
        expect(dispatcher.isRegistered(kind)).toBe(false);
        const row = created(await beginAuthorizationOperation(crowi, beginInput({ kind })));
        const before = await operations().findOne({ _id: row.operation._id });
        const result = await dispatcher.dispatch(row.operation, row.token);
        expect(result).toEqual({ kind: 'resumer-not-registered', operationId: row.operation._id });
        // The default resumer changed nothing.
        expect(await operations().findOne({ _id: row.operation._id })).toEqual(before);
      }

      // A kind this code does not know is reported and kept exactly as stored, lease included.
      const unknownId = newId();
      await operations().insertOne({
        _id: unknownId,
        kind: 'a-future-kind',
        state: 'pending',
        actorKey: 'user:000000000000000000000001',
        command: 'future',
        idempotencyKey: 'future-key',
        requestFingerprint: FINGERPRINT,
        intent: { future: true },
        progress: { step: 9 },
        result: null,
        lease: { owner: 'future-worker', until: new Date(Date.now() - 1000), token: 'future-token' },
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: null,
      });
      const stored = await operations().findOne({ _id: unknownId });
      const unknownResult = await dispatcher.dispatch(stored as never, 'irrelevant');
      expect(unknownResult).toEqual({ kind: 'unknown-operation-kind', operationId: unknownId, storedKind: 'a-future-kind' });
      expect(await operations().findOne({ _id: unknownId })).toEqual(stored);

      // The sweep reports it too, and neither reclaims it nor changes it.
      const sweep = await sweepAuthorizationOperations(crowi, dispatcher);
      expect(sweep.issues).toContainEqual({ code: 'unknown-operation-kind', operationId: String(unknownId) });
      expect(await operations().findOne({ _id: unknownId })).toEqual(stored);
    });
  });

  describe('audit and invalidation obligations', () => {
    /** A resumer that stands in for a producer: one durable domain step, then the shared obligations. */
    const producerResumer = (domainSteps: string[]): AuthorizationOperationResumer => ({
      inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
      async resume(c, operation, token, context) {
        const handle = createOperationHandle(c, operation, token);
        if (handle.progress.firstDurableStep !== true) {
          domainSteps.push('domain-write');
          if ((await advanceOperationProgress(handle, { firstDurableStep: true })) === 'lease-lost') return 'lease-lost';
        }
        const audit = await runAuditObligation(handle, context!);
        if (audit === 'lease-lost') return 'lease-lost';
        if (audit !== 'done') return 'pending';
        const invalidation = await runInvalidationObligation(handle, context!);
        if (invalidation === 'lease-lost') return 'lease-lost';
        if (invalidation !== 'done') return 'pending';
        const done = await completeAuthorizationOperation(c, handle.id, token, { kind: 'applied' });
        return done === 'succeeded' ? 'completed' : done === 'lease-lost' ? 'lease-lost' : 'pending';
      },
    });

    it('never mutates before begin and uses the registered fake audit appender once before reporting success while the default port leaves pending', async () => {
      const domainSteps: string[] = [];
      const recording = createRecordingPorts();
      const dispatcher = dispatcherWith(crowi, { 'membership-change': producerResumer(domainSteps) }, recording.ports);
      // Nothing changes before the operation exists.
      expect(domainSteps).toEqual([]);

      const first = created(await beginAuthorizationOperation(crowi, beginInput()));
      expect(domainSteps).toEqual([]);

      recording.failAudits(1);
      let result = await dispatcher.dispatch(first.operation, first.token);
      // The append failed: no success, still pending, the step is durable and is not repeated.
      expect(result).toEqual({ kind: 'resumed', operationId: first.operation._id, outcome: 'pending' });
      expect((await operations().findOne({ _id: first.operation._id }))?.state).toBe('pending');
      expect(recording.audits.size).toBe(0);

      const current = (await readAuthorizationOperationPrimary(crowi, first.operation._id))!;
      result = await dispatcher.dispatch(current, first.token);
      expect(result).toEqual({ kind: 'resumed', operationId: first.operation._id, outcome: 'completed' });
      expect(domainSteps).toEqual(['domain-write']);
      // One audit row for the operation, keyed by its id, and success only after it existed.
      expect([...recording.audits.keys()]).toEqual([String(first.operation._id)]);
      expect(recording.auditCalls).toHaveLength(2);
      const stored = await operations().findOne({ _id: first.operation._id });
      expect(stored).toMatchObject({ state: 'succeeded', progress: { audit: { appended: true } } });

      // A resumer rerun after the fact appends nothing more: the progress already records the row.
      const handle = createOperationHandle(crowi, stored as never, 'irrelevant');
      expect(await runAuditObligation(handle, { ports: recording.ports, portNotRegistered: () => undefined })).toBe('done');
      expect(recording.auditCalls).toHaveLength(2);

      // With the default port nothing can be appended: the dispatcher reports it and the operation stays pending.
      const defaults = dispatcherWith(crowi, { 'membership-change': producerResumer([]) });
      const second = created(await beginAuthorizationOperation(crowi, beginInput()));
      const unregistered = await defaults.dispatch(second.operation, second.token);
      expect(unregistered).toEqual({ kind: 'port-not-registered', operationId: second.operation._id, port: 'audit' });
      expect(await operations().findOne({ _id: second.operation._id })).toMatchObject({ state: 'pending', progress: { firstDurableStep: true } });
      expect((await operations().findOne({ _id: second.operation._id }))?.progress.audit).toBeUndefined();
    });

    it('records and retries the registered fake invalidation publisher and leaves the default port pending without treating delivery as the canonical save gate', async () => {
      const recording = createRecordingPorts();
      const dispatcher = dispatcherWith(crowi, { 'membership-change': producerResumer([]) }, recording.ports);
      const first = created(
        await beginAuthorizationOperation(
          crowi,
          beginInput({ intent: intentWith({ audit: null, invalidation: { kind: 'policy', policyId: hexOf(newId()) } }) }),
        ),
      );

      recording.failInvalidations(1);
      expect(await dispatcher.dispatch(first.operation, first.token)).toEqual({ kind: 'resumed', operationId: first.operation._id, outcome: 'pending' });
      // The failure is a count and a closed code, and the operation stays pending for the next attempt.
      const afterFailure = await operations().findOne({ _id: first.operation._id });
      expect(afterFailure).toMatchObject({ state: 'pending', progress: { invalidation: { accepted: false, attempts: 1, lastFailureCode: 'publish-failed' } } });
      expect(JSON.stringify(afterFailure?.progress)).not.toContain('unavailable');
      expect(recording.publications).toHaveLength(0);

      // The next attempt publishes, records acceptance, and only then may the operation finish.
      expect(await dispatcher.dispatch((await readAuthorizationOperationPrimary(crowi, first.operation._id))!, first.token)).toEqual({
        kind: 'resumed',
        operationId: first.operation._id,
        outcome: 'completed',
      });
      expect(recording.publications).toHaveLength(1);
      expect(await operations().findOne({ _id: first.operation._id })).toMatchObject({
        state: 'succeeded',
        progress: { invalidation: { accepted: true, attempts: 2 } },
      });

      // The default publisher is not registered: reported, pending, nothing recorded as accepted.
      const defaults = dispatcherWith(
        crowi,
        { 'membership-change': producerResumer([]) },
        { ...recording.ports, invalidationPublisher: createDefaultPublisher() },
      );
      const second = created(await beginAuthorizationOperation(crowi, beginInput({ intent: intentWith({ audit: null }) })));
      expect(await defaults.dispatch(second.operation, second.token)).toEqual({
        kind: 'port-not-registered',
        operationId: second.operation._id,
        port: 'invalidation',
      });
      expect(await operations().findOne({ _id: second.operation._id })).toMatchObject({ state: 'pending' });
      expect((await operations().findOne({ _id: second.operation._id }))?.progress.invalidation).toBeUndefined();

      // Success needs the invalidation checkpoint: an operation whose publication was never accepted cannot be completed.
      const third = created(await beginAuthorizationOperation(crowi, beginInput({ intent: intentWith({ audit: null }) })));
      expect(await completeAuthorizationOperation(crowi, third.operation._id, third.token, { kind: 'applied' })).toBe('obligations-pending');
    });
  });

  describe('policy evidence and the head step', () => {
    /** A policy at head R0 and an operation that will publish its own snapshot revision on top of it. */
    async function policyOperation() {
      const member = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('user', member._id, 'read')]);
      const policyRevision = hexOf(newId());
      const begun = created(
        await beginAuthorizationOperation(
          crowi,
          beginInput({
            kind: 'policy-edit',
            intent: intentWith({
              policy: { policyId: hexOf(head._id), policyRevision, expectedHeadRevision: head.headRevision },
              invalidation: { kind: 'policy', policyId: hexOf(head._id) },
            }),
          }),
        ),
      );
      return { head, policyRevision, begun };
    }

    // A revision's bindings are fixed by its intent: repeating the preparation (a resume) uses the same ones.
    const membersByRevision = new Map<string, Types.ObjectId>();
    const prepare = async (
      head: Awaited<ReturnType<typeof publishPolicy>>,
      policyRevision: string,
      ownerOperationId: Types.ObjectId,
      expectedHeadRevision: string | null,
    ) => {
      const memberId = membersByRevision.get(policyRevision) ?? (await makeUser(crowi))._id;
      membersByRevision.set(policyRevision, memberId);
      const validation = await validatePageAccessBindings(crowi, [binding('user', memberId, 'read')]);
      if (validation.kind !== 'ok') throw new Error('bindings rejected');
      const snapshot = await createConfirmedSnapshot(crowi, {
        policyId: head._id,
        policyRevision: policyRevision as never,
        ownerOperationId,
        expectedHeadRevision: expectedHeadRevision as never,
        bindings: validation.bindings,
        scope: head.anchorPageId ? { kind: 'page', anchorPageId: head.anchorPageId, publisher: 'system' } : { kind: 'root' },
      });
      if (snapshot.kind !== 'complete') throw new Error(`snapshot ${snapshot.kind}`);
      return snapshot.ref;
    };

    const contextOf = (recording = createRecordingPorts()) => ({ recording, context: { ports: recording.ports, portNotRegistered: () => undefined } });

    afterEach(async () => {
      await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
    });

    it('classifies policy evidence through semantic progress terminal and recovery model operations without applying prepared-only stale failure to Page transitions', async () => {
      const { head, policyRevision, begun } = await policyOperation();
      const id = begun.operation._id;
      const inspect = () => inspectPolicyIntentEvidence(crowi, begun.operation);

      // Nothing published, nothing prepared.
      expect(await inspect()).toEqual({ kind: 'absent' });
      // A complete manifest that never became head is prepared only.
      await prepare(head, policyRevision, id, head.headRevision);
      expect(await inspect()).toEqual({ kind: 'prepared-only' });

      // Prepared-only is a stale failure for a policy...
      const stale = createOperationHandle(crowi, begun.operation, begun.token);
      const { context, recording } = contextOf();
      expect(await settleOperationFromEvidence(stale, context, inspectPolicyIntentEvidence, { preparedOnly: 'stale-failure' })).toEqual({
        kind: 'failed',
        code: 'stale-prepared',
      });
      expect(await operations().findOne({ _id: id })).toMatchObject({
        state: 'failed',
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'stale-prepared' } },
      });

      // ...and a state to resume for a Page transition: the same evidence does not fail the operation there.
      const other = created(
        await beginAuthorizationOperation(crowi, beginInput({ kind: 'policy-edit', intent: begun.operation.intent as never, idempotencyKey: 'other-key-1' })),
      );
      const resumeHandle = createOperationHandle(crowi, other.operation, other.token);
      expect(await settleOperationFromEvidence(resumeHandle, context, async () => ({ kind: 'prepared-only' }), { preparedOnly: 'resume' })).toEqual({
        kind: 'pending',
        reason: 'resume',
      });
      expect((await operations().findOne({ _id: other.operation._id }))?.state).toBe('pending');

      // Publishing the head makes the same operation's revision current.
      const fresh = await policyOperation();
      const freshRef = await prepare(fresh.head, fresh.policyRevision, fresh.begun.operation._id, fresh.head.headRevision);
      expect(await swapHead(crowi, fresh.head._id, fresh.head.headRevision, freshRef)).toBe('ok');
      expect(await inspectPolicyIntentEvidence(crowi, fresh.begun.operation)).toEqual({ kind: 'applied-current' });

      // Another publication on top of it: still applied, now superseded.
      const nextRevision = hexOf(newId());
      const nextRef = await prepare(fresh.head, nextRevision, newId(), fresh.policyRevision);
      expect(await swapHead(crowi, fresh.head._id, fresh.policyRevision as never, nextRef)).toBe('ok');
      expect(await inspectPolicyIntentEvidence(crowi, fresh.begun.operation)).toEqual({ kind: 'applied-superseded' });

      // Both applied classes finish as ONE accepted mutation: audit once, invalidation once, a terminal success — the superseded one with its own result.
      const superseded = createOperationHandle(crowi, fresh.begun.operation, fresh.begun.token);
      expect(await settleOperationFromEvidence(superseded, context, inspectPolicyIntentEvidence, { preparedOnly: 'stale-failure' })).toEqual({
        kind: 'succeeded',
        superseded: true,
      });
      expect(await operations().findOne({ _id: fresh.begun.operation._id })).toMatchObject({ state: 'succeeded', result: { kind: 'applied-then-superseded' } });
      expect(recording.audits.size).toBe(1);
      expect(recording.publications).toHaveLength(1);

      // A hole in the chain and a loop in it cannot be judged: the operation is flagged and kept pending, never guessed.
      const broken = await policyOperation();
      await prepare(broken.head, broken.policyRevision, broken.begun.operation._id, broken.head.headRevision);
      const r1 = hexOf(newId());
      const r2 = hexOf(newId());
      const ref1 = await prepare(broken.head, r1, newId(), broken.head.headRevision);
      expect(await swapHead(crowi, broken.head._id, broken.head.headRevision, ref1)).toBe('ok');
      const ref2 = await prepare(broken.head, r2, newId(), r1);
      expect(await swapHead(crowi, broken.head._id, r1 as never, ref2)).toBe('ok');
      await collectionOf('pageaccesssnapshotmanifests').deleteOne({ policyId: broken.head._id, policyRevision: r1 });
      expect(await inspectPolicyIntentEvidence(crowi, broken.begun.operation)).toEqual({ kind: 'indeterminate', code: 'missing-predecessor' });
      const flagged = createOperationHandle(crowi, broken.begun.operation, broken.begun.token);
      expect(await settleOperationFromEvidence(flagged, context, inspectPolicyIntentEvidence, { preparedOnly: 'stale-failure' })).toEqual({
        kind: 'recovery-required',
        code: 'missing-predecessor',
      });
      expect(await operations().findOne({ _id: broken.begun.operation._id })).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'missing-predecessor' },
      });

      await collectionOf('pageaccesssnapshotmanifests').updateOne(
        { policyId: broken.head._id, policyRevision: broken.head.headRevision },
        { $set: { expectedHeadRevision: r2 } },
      );
      await collectionOf('pageaccesssnapshotmanifests').insertOne({
        policyId: broken.head._id,
        policyRevision: r1,
        ownerOperationId: null,
        expectedHeadRevision: broken.head.headRevision,
        digest: 'd',
        principalKeys: [],
        bindingCount: 0,
        state: 'complete',
      });
      expect(await inspectPolicyIntentEvidence(crowi, broken.begun.operation)).toEqual({ kind: 'indeterminate', code: 'cyclic-predecessor' });
    });

    it('D-6 の自分の manifest 不在・predecessor 欠損は absent、確認不足で終端、既存 manifest の owner / chain 分類は維持', async () => {
      // A chain with a hole: the current head's predecessor manifest is gone.
      const broken = await policyOperation();
      const r1 = hexOf(newId());
      const ref1 = await prepare(broken.head, r1, newId(), broken.head.headRevision);
      expect(await swapHead(crowi, broken.head._id, broken.head.headRevision, ref1)).toBe('ok');
      await collectionOf('pageaccesssnapshotmanifests').deleteOne({ policyId: broken.head._id, policyRevision: broken.head.headRevision });
      // Without a manifest of its own, the operation never reached the chain: absent, whatever the chain looks like.
      expect(await inspectPolicyIntentEvidence(crowi, broken.begun.operation)).toEqual({ kind: 'absent' });

      // So a refusal before anything was prepared (a missing confirmation) ends it as a terminal failure.
      expect(
        await failAuthorizationOperationAfterConflict(crowi, broken.begun.operation._id, broken.begun.token, inspectPolicyIntentEvidence, {
          code: 'destructive-confirmation-required',
        }),
      ).toBe('failed');
      expect(await operations().findOne({ _id: broken.begun.operation._id })).toMatchObject({
        state: 'failed',
        result: { failure: { kind: 'conflict', code: 'destructive-confirmation-required' } },
      });

      // With its own manifest, the owner is checked first and the chain classification is unchanged.
      const owned = await policyOperation();
      await prepare(owned.head, owned.policyRevision, owned.begun.operation._id, owned.head.headRevision);
      expect(await inspectPolicyIntentEvidence(crowi, owned.begun.operation)).toEqual({ kind: 'prepared-only' });
      const foreign = await policyOperation();
      await prepare(foreign.head, foreign.policyRevision, newId(), foreign.head.headRevision);
      expect(await inspectPolicyIntentEvidence(crowi, foreign.begun.operation)).toEqual({ kind: 'indeterminate', code: 'corrupt-evidence' });
      const holed = await policyOperation();
      await prepare(holed.head, holed.policyRevision, holed.begun.operation._id, holed.head.headRevision);
      const h1 = hexOf(newId());
      expect(await swapHead(crowi, holed.head._id, holed.head.headRevision, await prepare(holed.head, h1, newId(), holed.head.headRevision))).toBe('ok');
      await collectionOf('pageaccesssnapshotmanifests').deleteOne({ policyId: holed.head._id, policyRevision: holed.head.headRevision });
      expect(await inspectPolicyIntentEvidence(crowi, holed.begun.operation)).toEqual({ kind: 'indeterminate', code: 'missing-predecessor' });
    });

    it('fails A as stale after A prepare and B publish instead of replaying pending forever', async () => {
      const a = await policyOperation();
      const refA = await prepare(a.head, a.policyRevision, a.begun.operation._id, a.head.headRevision);

      // B prepares and publishes on the same head before A's publication.
      const revisionB = hexOf(newId());
      const refB = await prepare(a.head, revisionB, newId(), a.head.headRevision);
      expect(await swapHead(crowi, a.head._id, a.head.headRevision, refB)).toBe('ok');

      const handle = createOperationHandle(crowi, a.begun.operation, a.begun.token);
      const outcome = await runPolicyHeadStep(handle, { policyId: a.head._id, expectedHeadRevision: a.head.headRevision, ref: refA });
      expect(outcome).toEqual({ kind: 'stale-prepared' });

      // The operation does not stay pending: settling turns the stale preparation into a terminal conflict.
      const { context } = contextOf();
      expect(await settleOperationFromEvidence(handle, context, inspectPolicyIntentEvidence, { preparedOnly: 'stale-failure' })).toEqual({
        kind: 'failed',
        code: 'stale-prepared',
      });
      expect(
        await beginAuthorizationOperation(crowi, {
          ...beginInput(),
          actorKey: a.begun.operation.actorKey,
          command: a.begun.operation.command,
          idempotencyKey: a.begun.operation.idempotencyKey,
        }),
      ).toMatchObject({
        kind: 'replay',
        state: 'failed',
        result: { failure: { kind: 'conflict', code: 'stale-prepared' } },
      });
    });

    it('resumes a completed manifest before head publication as already complete and continues publication', async () => {
      const a = await policyOperation();
      // First holder: prepares and completes the manifest, then stops before publishing the head.
      const first = await prepare(a.head, a.policyRevision, a.begun.operation._id, a.head.headRevision);
      expect((await readPolicyHead(a.head._id)).headRevision).toBe(a.head.headRevision);

      // A later holder repeats the preparation: the same owner and digest converge on the same snapshot (already complete), never a conflict.
      await expireLease(operations(), a.begun.operation._id);
      const resumed = await beginAuthorizationOperation(crowi, {
        ...beginInput(),
        actorKey: a.begun.operation.actorKey,
        command: a.begun.operation.command,
        idempotencyKey: a.begun.operation.idempotencyKey,
        owner: 'owner-b',
      });
      expect(resumed.kind).toBe('resume');
      const again = await prepare(a.head, a.policyRevision, a.begun.operation._id, a.head.headRevision);
      expect(again).toEqual(first);
      const manifests = await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId: a.head._id, policyRevision: a.policyRevision });
      expect(manifests).toBe(1);

      // Publication continues from there and the head moves exactly once.
      const handle = createOperationHandle(crowi, (resumed as Resumed).operation, (resumed as Resumed).token);
      expect(await runPolicyHeadStep(handle, { policyId: a.head._id, expectedHeadRevision: a.head.headRevision, ref: again })).toEqual({ kind: 'published' });
      const after = await readPolicyHead(a.head._id);
      expect(after.headRevision).toBe(a.policyRevision);
      expect(after.authorizationEpoch).toBe(a.head.authorizationEpoch + 1);

      // A resumer that runs the head step once more finds its own revision current: an idempotent replay, no second epoch.
      expect(await runPolicyHeadStep(handle, { policyId: a.head._id, expectedHeadRevision: a.head.headRevision, ref: again })).toEqual({ kind: 'published' });
      expect((await readPolicyHead(a.head._id)).authorizationEpoch).toBe(a.head.authorizationEpoch + 1);
    });

    const readPolicyHead = async (policyId: Types.ObjectId) => {
      const { readCurrentPolicy } = await import('src/models/page-access-policy');
      const policy = await readCurrentPolicy(crowi, policyId);
      if (!policy) throw new Error('policy vanished');
      return policy;
    };
  });

  describe('actor state steps', () => {
    afterEach(async () => {
      await clearCollections('userauthorizationstates', 'rolememberships', 'pagelinkclaims');
      await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    });

    const stepInput = (userId: Types.ObjectId) =>
      beginInput({ kind: 'membership-change', intent: intentWith({ invalidation: { kind: 'actor', userId: hexOf(userId) } }) });

    const casAdd = (operationId: Types.ObjectId, userId: Types.ObjectId, expectedGeneration: number, next: Types.ObjectId[]) => () =>
      compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId, expectedGeneration, next });

    const absentInspector = async () => ({ kind: 'absent' as const });

    it('fails an actor-state zero match only for exact expected plus one foreign target and marks plus two indeterminate', async () => {
      const user = await makeUser(crowi);
      const [r1, r2, r3] = [await makeRole(crowi), await makeRole(crowi), await makeRole(crowi)];

      // Another operation wins first: exactly one generation on, a different set. Not this operation's change.
      const foreign = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [r2] });
      expect(foreign.kind).toBe('accepted');
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      const handleA = createOperationHandle(crowi, a.operation, a.token);
      const outcomeA = await runActorStateStep(handleA, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [r1]) });
      expect(outcomeA).toEqual({ kind: 'foreign-winner', generation: 1 });
      // Nothing of A applied: the failure is allowed, and the terminal conflict replays.
      expect(await failAuthorizationOperationAfterConflict(crowi, a.operation._id, a.token, absentInspector, { code: 'actor-generation-stale' })).toBe(
        'failed',
      );
      expect(await operations().findOne({ _id: a.operation._id })).toMatchObject({
        state: 'failed',
        result: { failure: { kind: 'conflict', code: 'actor-generation-stale' } },
      });

      // Two generations on, with no record that this operation applied: it may have been applied and then superseded. Not failed.
      const user2 = await makeUser(crowi);
      await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user2._id, expectedGeneration: 0, next: [r1] });
      await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user2._id, expectedGeneration: 1, next: [r1, r2] });
      const b = created(await beginAuthorizationOperation(crowi, stepInput(user2._id)));
      const handleB = createOperationHandle(crowi, b.operation, b.token);
      const outcomeB = await runActorStateStep(handleB, { userId: user2._id, expectedGeneration: 0, cas: casAdd(b.operation._id, user2._id, 0, [r3]) });
      expect(outcomeB).toEqual({ kind: 'indeterminate', generation: 2 });
      expect(await operations().findOne({ _id: b.operation._id })).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'actor-generation-advanced' },
      });
      // The relation view was still brought to the current authority.
      const rows = await collectionOf('rolememberships').find({ userId: user2._id, present: true }).toArray();
      expect(rows.map((row) => String(row.roleId)).sort()).toEqual([String(r1), String(r2)].sort());
    });

    it('passes only the opaque accepted actor cas result to relation materialization and cannot revive a newer opposite state', async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi);
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      const handle = createOperationHandle(crowi, a.operation, a.token);
      const step = await runActorStateStep(handle, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [role]) });
      expect(step.kind).toBe('accepted');
      if (step.kind !== 'accepted') return;

      // Only the capability the CAS minted is honoured; a look-alike built from a readback is not.
      const forged = { userId: user._id, generation: 1, kind: 'roleIds', target: [role] } as never;
      await expect(addRoleMembership(crowi, { roleId: role, accepted: forged })).rejects.toThrow();
      expect(await addRoleMembership(crowi, { roleId: role, accepted: step.accepted })).toEqual({ kind: 'applied' });
      expect(await collectionOf('rolememberships').countDocuments({ userId: user._id, roleId: role, present: true })).toBe(1);

      // A newer, opposite change lands (the role is removed at generation 2) ...
      const assessment = await assessManagerLoss(crowi, { roleId: role, userId: user._id, expectedGeneration: 1 });
      const removed = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: user._id,
        expectedGeneration: 1,
        roleId: role,
        assessment: assessment.assessment,
      });
      expect(removed.kind).toBe('accepted');
      if (removed.kind !== 'accepted') return;
      expect(await removeRoleMembership(crowi, { roleId: role, accepted: removed.accepted })).toEqual({ kind: 'applied' });
      // ... and a delayed materialization of the older accepted change cannot bring the member back.
      expect(await addRoleMembership(crowi, { roleId: role, accepted: step.accepted })).toEqual({ kind: 'generation-noop' });
      expect(await collectionOf('rolememberships').findOne({ userId: user._id, roleId: role })).toMatchObject({ present: false, actorGeneration: 2 });
    });

    it('does not report failed when A applies generation six and B supersedes it at generation seven before A resumes', async () => {
      const user = await makeUser(crowi);
      const roles = [await makeRole(crowi), await makeRole(crowi), await makeRole(crowi)];
      // Bring the actor to generation 5 with unrelated changes.
      let current: Types.ObjectId[] = [];
      for (let generation = 0; generation < 5; generation++) {
        current = [...current];
        const extra = await makeRole(crowi);
        current.push(extra);
        expect(
          (await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: generation, next: current })).kind,
        ).toBe('accepted');
      }
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      const handleA = createOperationHandle(crowi, a.operation, a.token);
      // A applies at generation 6 and records that its CAS completed, then stops before the relation write.
      const nextA = [...current, roles[0]];
      const applied = await runActorStateStep(handleA, { userId: user._id, expectedGeneration: 5, cas: casAdd(a.operation._id, user._id, 5, nextA) });
      expect(applied).toMatchObject({ kind: 'accepted', accepted: { generation: 6 } });
      // B supersedes it at generation 7.
      expect(
        (await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 6, next: [...nextA, roles[1]] }))
          .kind,
      ).toBe('accepted');

      // A resumes: its replay is stale by two generations, but its CAS completion is recorded, so it is applied (superseded), not failed.
      await expireLease(operations(), a.operation._id);
      const resumed = await reclaimAuthorizationOperation(crowi, a.operation._id, 'owner-b');
      if (resumed.kind !== 'ok') throw new Error('not reclaimable');
      const handleB = createOperationHandle(crowi, resumed.operation, resumed.token);
      const outcome = await runActorStateStep(handleB, { userId: user._id, expectedGeneration: 5, cas: casAdd(a.operation._id, user._id, 5, nextA) });
      expect(outcome).toEqual({ kind: 'superseded-applied', generation: 7 });
      expect((await operations().findOne({ _id: a.operation._id }))?.state).toBe('pending');
      // The relation rows follow the current snapshot: both A's role and B's are present.
      const rows = await collectionOf('rolememberships').find({ userId: user._id, present: true }).toArray();
      expect(rows.map((row) => String(row.roleId))).toEqual(expect.arrayContaining([String(roles[0]), String(roles[1])]));
    });

    it('accepts an exact target replay without advancing generation again', async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi);
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      const handle = createOperationHandle(crowi, a.operation, a.token);
      const first = await runActorStateStep(handle, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [role]) });
      expect(first).toMatchObject({ kind: 'accepted', accepted: { generation: 1 } });

      // The same CAS again (a resumed holder) is an exact replay: accepted with the same capability, generation untouched.
      await expireLease(operations(), a.operation._id);
      const resumed = await reclaimAuthorizationOperation(crowi, a.operation._id, 'owner-b');
      if (resumed.kind !== 'ok') throw new Error('not reclaimable');
      const replay = await runActorStateStep(createOperationHandle(crowi, resumed.operation, resumed.token), {
        userId: user._id,
        expectedGeneration: 0,
        cas: casAdd(a.operation._id, user._id, 0, [role]),
      });
      expect(replay).toMatchObject({ kind: 'accepted', accepted: { generation: 1 } });
      expect((await readUserAuthorizationState(crowi, user._id)).generation).toBe(1);
    });

    it('rejects terminal failure from a former token after a delayed domain CAS lands', async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi);
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));

      // The former holder's domain CAS lands late, after its lease was taken over.
      await expireLease(operations(), a.operation._id);
      const takeover = await reclaimAuthorizationOperation(crowi, a.operation._id, 'owner-b');
      if (takeover.kind !== 'ok') throw new Error('not reclaimable');
      expect(
        (await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: a.operation._id, userId: user._id, expectedGeneration: 0, next: [role] })).kind,
      ).toBe('accepted');

      // It then tries to fail the operation on the strength of a stale view: refused, the operation is untouched.
      expect(await failAuthorizationOperationAfterConflict(crowi, a.operation._id, a.token, absentInspector, { code: 'actor-generation-stale' })).toBe(
        'lease-lost',
      );
      expect(await operations().findOne({ _id: a.operation._id })).toMatchObject({ state: 'pending', result: null });
      // The current holder sees the applied change and can finish it.
      const handle = createOperationHandle(crowi, takeover.operation, takeover.token);
      const replay = await runActorStateStep(handle, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [role]) });
      expect(replay.kind).toBe('accepted');
    });

    it('completes a membership operation whose replay is stale because a claim cas advanced the generation by reconciling relations from the recorded cas completion', async () => {
      const user = await makeUser(crowi);
      const role = await makeRole(crowi);
      const pageId = await insertRawPage();
      const a = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      const handle = createOperationHandle(crowi, a.operation, a.token);
      const applied = await runActorStateStep(handle, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [role]) });
      expect(applied.kind).toBe('accepted');
      // Crash before the relation write. Meanwhile a claim CAS advances the same actor's generation.
      expect((await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: [{ pageId }] })).kind).toBe('accepted');
      expect(await collectionOf('rolememberships').countDocuments({ userId: user._id })).toBe(0);

      await expireLease(operations(), a.operation._id);
      const resumed = await reclaimAuthorizationOperation(crowi, a.operation._id, 'owner-b');
      if (resumed.kind !== 'ok') throw new Error('not reclaimable');
      const resumedHandle = createOperationHandle(crowi, resumed.operation, resumed.token);
      expect(resumedHandle.progress.cas).toMatchObject({ completed: true, generation: 1 });

      // Two generations on, so the replay cannot be told apart from a foreign change by the set alone: the recorded CAS completion decides.
      const outcome = await runActorStateStep(resumedHandle, { userId: user._id, expectedGeneration: 0, cas: casAdd(a.operation._id, user._id, 0, [role]) });
      expect(outcome).toEqual({ kind: 'superseded-applied', generation: 2 });
      // The relation view was reconciled from the current authoritative snapshot, without a capability.
      expect(await collectionOf('rolememberships').findOne({ userId: user._id, roleId: role })).toMatchObject({ present: true, actorGeneration: 2 });
      expect(await collectionOf('pagelinkclaims').findOne({ userId: user._id, pageId })).toMatchObject({ present: true, actorGeneration: 2 });

      // The operation then finishes through the shared obligations as one accepted mutation.
      const recording = createRecordingPorts();
      const context = { ports: recording.ports, portNotRegistered: () => undefined };
      expect(await runAuditObligation(resumedHandle, context)).toBe('done');
      expect(await runInvalidationObligation(resumedHandle, context)).toBe('done');
      expect(await completeAuthorizationOperation(crowi, a.operation._id, resumed.token, { kind: 'applied-then-superseded' })).toBe('succeeded');
      expect(await operations().findOne({ _id: a.operation._id })).toMatchObject({ state: 'succeeded' });
    });
  });

  describe('the admin sweep', () => {
    const TARGET_DIGEST = 'a'.repeat(64);
    const pages = () => collectionOf('pages');
    const REVISIONS = () => collectionOf('revisions');

    afterEach(async () => {
      await pages().deleteMany({ path: /^\/authz-/ });
    });

    /** Insert `count` expired pending operations of one kind, with distinct expiry times, straight through the driver. */
    async function insertExpiredOperations(count: number, kind: string, base = Date.now() - 24 * 3600 * 1000) {
      const docs = Array.from({ length: count }, (_, i) => ({
        _id: newId(),
        kind,
        state: 'pending',
        actorKey: 'user:000000000000000000000001',
        command: 'bulk',
        idempotencyKey: `bulk-${i}-${hexOf(newId())}`,
        requestFingerprint: FINGERPRINT,
        intent: intentWith(),
        progress: { firstDurableStep: false },
        result: null,
        lease: { owner: 'dead-worker', until: new Date(base + i), token: `dead-${i}` },
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: null,
      }));
      await operations().insertMany(docs);
      return docs;
    }

    /** A resumer standing in for a producer: it finishes the operation it was handed. */
    const finishingResumer = (calls: string[] = []): AuthorizationOperationResumer => ({
      inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
      async resume(c, operation, token) {
        calls.push(String(operation._id));
        return (await terminalize(c, { id: operation._id, token, result: { kind: 'applied' } })) === 'terminalized' ? 'completed' : 'lease-lost';
      },
    });

    /** A page-transition operation with markers on `count` real pages, in the requested state. */
    async function markedOperation(
      options: { count?: number; state?: 'pending' | 'succeeded' | 'failed'; expired?: boolean; kind?: 'pointer' | 'lifecycle'; recovery?: boolean } = {},
    ) {
      const count = options.count ?? 1;
      const kind = options.kind ?? 'pointer';
      const pageIds: Types.ObjectId[] = [];
      for (let i = 0; i < count; i++)
        pageIds.push(await insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: newId(), grantedUsers: [], accessGeneration: 1 }));
      const begun = created(
        await beginAuthorizationOperation(
          crowi,
          beginInput({
            kind: 'page-transition',
            intent: intentWith({
              transition: {
                kind,
                targetDigest: TARGET_DIGEST,
                ...(kind === 'lifecycle' ? { status: 'deleted' } : {}),
                region: { kind: 'pages', pageIds: pageIds.map(hexOf) },
              },
              invalidation: { kind: 'page-transition-operation', operationId: hexOf(newId()) },
            }),
          }),
        ),
      );
      for (const pageId of pageIds) {
        const placed = await setPageAccessTransition(crowi, { operationId: begun.operation._id, kind, targetDigest: TARGET_DIGEST, pageId });
        if (placed.kind !== 'set') throw new Error(`marker not set: ${placed.kind}`);
      }
      if (options.recovery) await markRecoveryRequired(crowi, { id: begun.operation._id, token: begun.token, code: 'corrupt-evidence' });
      if (options.state && options.state !== 'pending') {
        const result = options.state === 'failed' ? { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } } : { kind: 'applied' };
        await terminalize(crowi, { id: begun.operation._id, token: begun.token, result });
      } else if (options.expired) {
        await expireLease(operations(), begun.operation._id);
      }
      return { pageIds, begun };
    }

    const OPERATIONS_DONE = { done: true } as const;
    const cursorWith = (over: Partial<AuthorizationSweepCursorV1>): AuthorizationSweepCursorV1 => ({
      version: 1,
      operations: OPERATIONS_DONE,
      markers: { done: false, after: null },
      revisions: { done: true },
      ...over,
    });

    it('uses the state lease until and id index with a lease until and id tuple cursor and versioned stage cursors', async () => {
      const indexes = await operations().listIndexes().toArray();
      expect(indexes.some((index) => JSON.stringify(index.key) === JSON.stringify({ state: 1, 'lease.until': 1, _id: 1 }))).toBe(true);

      // Five operations that expired at the very same instant: the tuple cursor breaks the tie by id, with no repeat and no gap.
      const same = new Date(Date.now() - 60_000);
      const docs = await insertExpiredOperations(5, 'role-write');
      await operations().updateMany({ _id: { $in: docs.map((d) => d._id) } }, { $set: { 'lease.until': same } });
      const now = await readPrimaryServerTime(crowi);
      const ids = docs.map((d) => String(d._id)).sort();

      const first = await findExpiredPendingOperations(crowi, { after: null, limit: 2, now });
      expect(first.items.map((op) => String(op._id))).toEqual(ids.slice(0, 2));
      const second = await findExpiredPendingOperations(crowi, { after: first.next, limit: 2, now });
      expect(second.items.map((op) => String(op._id))).toEqual(ids.slice(2, 4));
      const third = await findExpiredPendingOperations(crowi, { after: second.next, limit: 2, now });
      expect(third.items.map((op) => String(op._id))).toEqual(ids.slice(4));
      expect(third.next).toBeNull();

      // The versioned three-stage cursor round-trips through validation untouched.
      const cursor = cursorWith({ operations: { done: false, after: { until: same.toISOString(), id: ids[0] } } });
      expect(validateSweepCursor(cursor)).toEqual(cursor);
      expect(freshSweepCursor()).toEqual({
        version: 1,
        operations: { done: false, after: null },
        markers: { done: false, after: null },
        revisions: { done: false, after: null },
      });
    });

    it('scans two hundred fifty expired pending operations in three pages of one hundred in index order without an explain SORT stage', async () => {
      const docs = await insertExpiredOperations(250, 'role-write');
      const now = await readPrimaryServerTime(crowi);
      const seen: string[] = [];
      let after = null as Awaited<ReturnType<typeof findExpiredPendingOperations>>['next'];
      const sizes: number[] = [];
      for (let page = 0; page < 3; page++) {
        const result = await findExpiredPendingOperations(crowi, { after, limit: 100, now });
        sizes.push(result.items.length);
        seen.push(...result.items.map((op) => String(op._id)));
        after = result.next;
      }
      expect(sizes).toEqual([100, 100, 50]);
      // Index order: ascending expiry, which the fixture made ascending with the insert order.
      expect(seen).toEqual(docs.map((d) => String(d._id)));
      expect(after).toBeNull();

      // The plan of a continuation page is a bounded index scan in index order, never a blocking sort.
      const plan = await operations()
        .find(
          {
            state: 'pending',
            'lease.until': { $lte: now },
            $or: [{ 'lease.until': { $gt: docs[99].lease.until } }, { 'lease.until': docs[99].lease.until, _id: { $gt: docs[99]._id } }],
          },
          { sort: { 'lease.until': 1, _id: 1 }, limit: 101 },
        )
        .explain('queryPlanner');
      const winning = JSON.stringify((plan as { queryPlanner: { winningPlan: unknown } }).queryPlanner.winningPlan);
      expect(winning).toContain('IXSCAN');
      expect(winning).not.toContain('"stage":"SORT"');
    });

    it('rescans from the beginning and picks up an operation that expires after page one in the same invocation', async () => {
      const docs = await insertExpiredOperations(120, 'role-write');
      const late = created(await beginAuthorizationOperation(crowi, beginInput({ kind: 'role-write' })));
      const calls: string[] = [];
      const resumer = finishingResumer(calls);
      const wrapped: AuthorizationOperationResumer = {
        ...resumer,
        async resume(c, operation, token, context) {
          // While the first page is being worked, the late operation's lease expires — behind the cursor of this pass.
          if (calls.length === 0)
            await operations().updateOne({ _id: late.operation._id }, { $set: { 'lease.until': new Date(Date.now() - 10 * 24 * 3600 * 1000) } });
          return resumer.resume(c, operation, token, context);
        },
      };
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'role-write': wrapped }));

      expect(calls).toHaveLength(121);
      expect(calls).toContain(String(late.operation._id));
      expect(new Set(calls).size).toBe(121);
      expect(result.counts.completed).toBe(121);
      expect(result.issue).toBeUndefined();
      expect((await operations().findOne({ _id: late.operation._id }))?.state).toBe('succeeded');
      expect(await operations().countDocuments({ _id: { $in: docs.map((d) => d._id) }, state: 'succeeded' })).toBe(120);
    });

    it('returns quiescent after a full pass with zero successful reclaims even when an unknown kind row stays expired', async () => {
      await insertExpiredOperations(1, 'a-future-kind');
      const timeSpy = jest.spyOn(await import('src/models/authorization-operation'), 'readPrimaryServerTime');
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi));
      // One pass: the row is reported, never reclaimed, and does not count as work, so the sweep is quiescent at once.
      expect(result.issues).toHaveLength(1);
      expect(result.issues[0]).toMatchObject({ code: 'unknown-operation-kind' });
      expect(result.issue).toBeUndefined();
      expect(result.nextCursor === null || result.nextCursor.operations.done).toBe(true);
      // The operations stage read the primary clock once for its one pass (the marker stage reads its own).
      expect(timeSpy.mock.calls.length).toBeLessThanOrEqual(2);
    });

    it('reports sweep not quiescent after three passes with fresh reclaims and carries the marker stage cursor in a non null nextCursor', async () => {
      const [only] = await insertExpiredOperations(1, 'role-write');
      // A resumer that keeps the work coming: it hands the lease back as expired every time.
      const restless: AuthorizationOperationResumer = {
        inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
        async resume(_c, operation) {
          await operations().updateOne({ _id: operation._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
          return 'pending';
        },
      };
      // 150 markers of operations that do not exist: the marker stage has two batches of work.
      const opIds = [newId(), newId(), newId()].sort((a, b) => String(a).localeCompare(String(b)));
      await pages().insertMany(
        Array.from({ length: 150 }, (_, i) => ({
          path: `/authz-marker-${i}-${hexOf(newId())}`,
          redirectTo: null,
          accessGeneration: 2,
          accessPolicyTransition: { operationId: opIds[i % 3], kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} },
        })),
      );

      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'role-write': restless }));
      expect(result.issue).toBe('sweep-not-quiescent');
      expect(result.nextCursor).not.toBeNull();
      expect(result.nextCursor?.operations).toEqual({ done: false, after: null });
      // The marker stage's progress is carried, not restarted: it advanced one batch of 100.
      expect(result.nextCursor?.markers).toMatchObject({ done: false });
      const after = (result.nextCursor?.markers as { after: { operationId: Types.ObjectId; pageId: Types.ObjectId } }).after;
      expect(after.operationId).toBeDefined();
      expect(result.issues.filter((issue) => issue.code === 'orphan-marker')).toHaveLength(100);
      expect(await operations().findOne({ _id: only._id })).toMatchObject({ state: 'pending' });
      void only;
    });

    it('rejects malformed cursor pairs and leaves the inactive revision stage done', async () => {
      const bad: unknown[] = [
        null,
        'cursor',
        { version: 2, operations: { done: true }, markers: { done: true }, revisions: { done: true } },
        { version: 1, operations: { done: false, after: { until: 'yesterday', id: hexOf(newId()) } }, markers: { done: true }, revisions: { done: true } },
        { version: 1, operations: { done: false, after: { until: new Date().toISOString(), id: 'zzz' } }, markers: { done: true }, revisions: { done: true } },
        { version: 1, operations: { done: false, after: { until: new Date().toISOString() } }, markers: { done: true }, revisions: { done: true } },
        { version: 1, operations: { done: true }, markers: { done: false, after: { operationId: 'x', pageId: 'y' } }, revisions: { done: true } },
        { version: 1, operations: { done: true }, markers: { done: true }, revisions: { done: false, after: { pageId: newId() } } },
        { version: 1, operations: { done: 'maybe' }, markers: { done: true }, revisions: { done: true } },
      ];
      const updateSpy = jest.spyOn(mongoose.model('AuthorizationOperation').collection, 'updateOne');
      for (const cursor of bad) {
        await expect(sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor: cursor as never })).rejects.toBeInstanceOf(
          AuthorizationSweepCursorError,
        );
      }
      for (const batchSize of [0, 101, 1.5, -1]) {
        await expect(sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { batchSize })).rejects.toBeInstanceOf(AuthorizationSweepCursorError);
      }
      // Rejected before anything was written.
      expect(updateSpy).not.toHaveBeenCalled();

      // A fresh sweep of an idle system finishes in one invocation and the revision stage is done from the start.
      const idle = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi));
      expect(idle.nextCursor).toBeNull();
      const partial = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor: cursorWith({ markers: { done: false, after: null } }) });
      expect(partial.nextCursor?.revisions ?? { done: true }).toEqual({ done: true });
    });

    it('always returns done true for the phase one revision stage without scanning production revisions', async () => {
      // A staged Revision, as a later phase would write it: the phase one sweep must not so much as read it.
      const stagedId = newId();
      await REVISIONS().insertOne({
        _id: stagedId,
        body: 'staged',
        page: newId(),
        authorizationStage: { id: newId(), pageId: newId(), accessVectorDigest: 'd' },
      });
      const before = await REVISIONS().findOne({ _id: stagedId });
      const findSpy = jest.spyOn(crowi.model('Revision'), 'find');
      const collectionSpy = jest.spyOn(crowi.model('Revision').collection, 'find');

      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), {
        cursor: { version: 1, operations: { done: true }, markers: { done: false, after: null }, revisions: { done: false, after: null } },
      });
      expect(result.nextCursor).toBeNull();
      expect(result.counts.publishedRevisions).toBe(0);
      expect(findSpy).not.toHaveBeenCalled();
      expect(collectionSpy).not.toHaveBeenCalled();
      expect(await REVISIONS().findOne({ _id: stagedId })).toEqual(before);
      await REVISIONS().deleteOne({ _id: stagedId });
    });

    it('omits intent fingerprint binding actor path body and raw errors from the closed sweep report', async () => {
      const secretPath = '/authz-secret-path-body';
      const orphanPageId = await insertRawPage({
        path: secretPath,
        redirectTo: null,
        accessGeneration: 2,
        accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} },
      });
      const unknown = await insertExpiredOperations(1, 'a-future-kind');
      const unregistered = created(
        await beginAuthorizationOperation(
          crowi,
          beginInput({ kind: 'claim-change', actorKey: 'user:actor-secret-1', intent: intentWith({ audit: { body: 'secret body text' } }) }),
        ),
      );
      await expireLease(operations(), unregistered.operation._id);
      const stage = await markedOperation({ state: 'succeeded' });
      await pages().updateOne({ _id: stage.pageIds[0] }, { $set: { path: `${secretPath}-terminal`, effectiveAccessPolicyId: newId() } });

      const report = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi));
      const text = JSON.stringify(report);
      for (const secret of ['actor-secret', 'secret body text', secretPath, FINGERPRINT, 'user:', 'MongoServerError', 'stack', unregistered.token])
        expect(text).not.toContain(secret);
      // Closed shape: counts of fixed keys, issues of fixed codes with hex ids only.
      expect(Object.keys(report).sort()).toEqual(['counts', 'issues', 'nextCursor']);
      expect(Object.keys(report.counts).sort()).toEqual(['completed', 'issues', 'pending', 'publishedRevisions', 'resumed']);
      for (const issue of report.issues) {
        expect(Object.keys(issue).every((key) => ['code', 'operationId', 'pageId', 'revisionId'].includes(key))).toBe(true);
        for (const key of ['operationId', 'pageId', 'revisionId'] as const) {
          const value = (issue as Record<string, unknown>)[key];
          if (value !== undefined) expect(String(value)).toMatch(/^[0-9a-f]{24}$/);
        }
      }
      expect(report.issues.map((issue) => issue.code)).toEqual(
        expect.arrayContaining(['unknown-operation-kind', 'resumer-not-registered', 'orphan-marker', 'marker-of-terminal-operation']),
      );
      void [orphanPageId, unknown];
    });

    it('leaves a marker operation with a live lease untouched and unreported in the second stage', async () => {
      const { begun, pageIds } = await markedOperation({ count: 2 });
      const before = await operations().findOne({ _id: begun.operation._id });
      const pagesBefore = await pages()
        .find({ _id: { $in: pageIds } })
        .toArray();
      const calls: string[] = [];
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': finishingResumer(calls) }), {
        cursor: cursorWith({}),
      });
      expect(result.issues).toEqual([]);
      expect(calls).toEqual([]);
      expect(await operations().findOne({ _id: begun.operation._id })).toEqual(before);
      expect(
        await pages()
          .find({ _id: { $in: pageIds } })
          .toArray(),
      ).toEqual(pagesBefore);
    });

    it('reclaims an expired marker operation with a fresh token and resumes it exactly once', async () => {
      const { begun } = await markedOperation({ expired: true });
      const tokens: string[] = [];
      const resumer: AuthorizationOperationResumer = {
        inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
        async resume(_c, operation, token) {
          tokens.push(token);
          expect(operation.lease?.token).toBe(token);
          return 'pending';
        },
      };
      // Only the marker stage runs: the operation stage is marked done so the count is the second stage's own.
      await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': resumer }), { cursor: cursorWith({}) });
      expect(tokens).toHaveLength(1);
      expect(tokens[0]).not.toBe(begun.token);
      expect((await operations().findOne({ _id: begun.operation._id }))?.lease.token).toBe(tokens[0]);
    });

    it('deduplicates multiple markers for one operation to one resume per batch', async () => {
      await markedOperation({ count: 5, expired: true });
      let resumes = 0;
      const resumer: AuthorizationOperationResumer = {
        inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
        resume: async () => {
          resumes += 1;
          return 'pending';
        },
      };
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': resumer }), { cursor: cursorWith({}) });
      expect(resumes).toBe(1);
      expect(result.counts.resumed).toBe(1);
    });

    it('reports a fence or kind mismatch as marker-conflict without clearing the marker', async () => {
      const fenced = await markedOperation({ expired: true });
      await pages().updateOne({ _id: fenced.pageIds[0] }, { $set: { 'accessPolicyTransition.fence': '0'.repeat(64) } });
      const kinded = await markedOperation({ expired: true });
      await pages().updateOne({ _id: kinded.pageIds[0] }, { $set: { 'accessPolicyTransition.kind': 'lifecycle' } });

      let resumes = 0;
      const resumer: AuthorizationOperationResumer = {
        inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
        resume: async () => (resumes++, 'pending'),
      };
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': resumer }), { cursor: cursorWith({}) });

      expect(result.issues).toEqual(
        expect.arrayContaining([
          { code: 'marker-conflict', operationId: String(fenced.begun.operation._id), pageId: String(fenced.pageIds[0]) },
          { code: 'marker-conflict', operationId: String(kinded.begun.operation._id), pageId: String(kinded.pageIds[0]) },
        ]),
      );
      expect(resumes).toBe(0);
      for (const page of [fenced.pageIds[0], kinded.pageIds[0]]) {
        expect((await pages().findOne({ _id: page }))?.accessPolicyTransition).not.toBeNull();
        expect((await pages().findOne({ _id: page }))?.accessGeneration).toBe(2);
      }
    });

    it('advances an idempotent one-hundred-row cursor across added removed and replayed markers', async () => {
      const opIds = [newId(), newId(), newId()].sort((a, b) => String(a).localeCompare(String(b)));
      const inserted = await pages().insertMany(
        Array.from({ length: 230 }, (_, i) => ({
          path: `/authz-cursor-${String(i).padStart(3, '0')}-${hexOf(newId())}`,
          redirectTo: null,
          accessGeneration: 2,
          accessPolicyTransition: { operationId: opIds[Math.floor(i / 80)], kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} },
        })),
      );
      expect(inserted.insertedCount).toBe(230);

      const first = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor: cursorWith({}) });
      expect(first.issues).toHaveLength(100);
      expect(first.nextCursor?.markers).toMatchObject({ done: false });
      const cursor = first.nextCursor as AuthorizationSweepCursorV1;

      // Replaying the same cursor against the same state gives the same page: idempotent.
      const replay = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor });
      const replayAgain = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor });
      expect(replayAgain.issues).toEqual(replay.issues);

      // Between invocations: a marker behind the cursor is removed, one behind it is added, one ahead is added.
      const marks = (cursor.markers as { after: { operationId: Types.ObjectId; pageId: Types.ObjectId } }).after;
      const behind = await pages().findOne({ 'accessPolicyTransition.operationId': opIds[0] }, { sort: { _id: 1 } });
      await pages().updateOne({ _id: behind?._id }, { $unset: { accessPolicyTransition: '' } });
      const addedBehind = await insertRawPage({
        redirectTo: null,
        accessGeneration: 2,
        accessPolicyTransition: { operationId: opIds[0], kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} },
        _id: new (await import('mongoose')).Types.ObjectId('000000000000000000000001'),
      });
      const addedAhead = await insertRawPage({
        redirectTo: null,
        accessGeneration: 2,
        accessPolicyTransition: { operationId: opIds[2], kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} },
      });

      const seen = new Set<string>(first.issues.map((issue) => (issue as { pageId: string }).pageId));
      let next: AuthorizationSweepCursorV1 | null = cursor;
      while (next) {
        const result: Awaited<ReturnType<typeof sweepAuthorizationOperations>> = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), {
          cursor: next,
        });
        for (const issue of result.issues) seen.add((issue as { pageId: string }).pageId);
        next = result.nextCursor;
      }
      // Ahead of the cursor everything present is visited; the one added behind it waits for the next invocation.
      expect(seen.has(String(addedAhead))).toBe(true);
      expect(seen.has(String(addedBehind))).toBe(false);
      expect(seen.has(String(behind?._id))).toBe(true); // it was in the first page when it still had its marker
      // 230 original markers were all visited (the removed one in the first page), plus the one added ahead.
      expect(seen.size).toBe(231);
      void marks;
    });

    it('reports a recovery-required pending operation marker without terminal repair', async () => {
      const { begun, pageIds } = await markedOperation({ expired: true, recovery: true });
      let resumes = 0;
      const resumer: AuthorizationOperationResumer = {
        inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
        resume: async () => (resumes++, 'pending'),
      };
      const before = await pages().findOne({ _id: pageIds[0] });
      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': resumer }), { cursor: cursorWith({}) });
      expect(result.issues).toEqual([{ code: 'marker-of-recovery-required-operation', operationId: String(begun.operation._id), pageId: String(pageIds[0]) }]);
      expect(resumes).toBe(0);
      expect(await pages().findOne({ _id: pageIds[0] })).toEqual(before);
      expect((await operations().findOne({ _id: begun.operation._id }))?.state).toBe('pending');
    });

    it('keeps an indeterminate operation pending and reports its marker without terminal repair', async () => {
      const { begun, pageIds } = await markedOperation({ expired: true });
      // The operation's own evidence cannot be judged: it is flagged and stays pending.
      const reclaimed = await reclaimAuthorizationOperation(crowi, begun.operation._id, 'sweeper');
      if (reclaimed.kind !== 'ok') throw new Error('not reclaimable');
      const handle = createOperationHandle(crowi, reclaimed.operation, reclaimed.token);
      const { context } = { context: { ports: createRecordingPorts().ports, portNotRegistered: () => undefined } };
      expect(
        await settleOperationFromEvidence(handle, context, async () => ({ kind: 'indeterminate', code: 'corrupt-evidence' }), { preparedOnly: 'resume' }),
      ).toEqual({ kind: 'recovery-required', code: 'corrupt-evidence' });
      await expireLease(operations(), begun.operation._id);

      const result = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'page-transition': finishingResumer() }), { cursor: cursorWith({}) });
      expect(result.issues).toEqual([{ code: 'marker-of-recovery-required-operation', operationId: String(begun.operation._id), pageId: String(pageIds[0]) }]);
      expect((await operations().findOne({ _id: begun.operation._id }))?.state).toBe('pending');
      expect((await pages().findOne({ _id: pageIds[0] }))?.accessPolicyTransition).not.toBeNull();
    });

    describe('terminal succeeded lifecycle/sourceとfailedだがapplied resultはnever-applied clearしない、failed/証明済みnever-appliedはonline clear/completed加算、source=finalのappliedは残務検証後clear、closed-unprovenは保持、相関X/採用Yのdomain隔離', () => {
      it('clears only what the finished operation proves, online, and leaves the rest for the maintenance repair', async () => {
        const recording = createRecordingPorts();
        // A succeeded operation proves its domain applied: a Page still at its source is not "never applied".
        const succeeded = await markedOperation({ count: 2, state: 'succeeded' });
        const [atSource, atFinal] = succeeded.pageIds;
        const finalPolicy = newId();
        await pages().updateOne({ _id: atFinal }, { $set: { effectiveAccessPolicyId: finalPolicy, authorizationPath: '/final' } });
        recording.setPointerFinal(atFinal, { effectiveAccessPolicyId: finalPolicy, authorizationPath: '/final' });
        // A failed operation that never applied: its source markers are released online and counted.
        const failed = await markedOperation({ count: 1, state: 'failed' });
        // A failed operation whose progress shows the domain applied is not never-applied.
        const failedApplied = await markedOperation({ count: 1 });
        await advanceOperationProgress(createOperationHandle(crowi, failedApplied.begun.operation, failedApplied.begun.token), {
          firstDurableStep: true,
          domainApplied: true,
        });
        await terminalize(crowi, {
          id: failedApplied.begun.operation._id,
          token: failedApplied.begun.token,
          result: { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } },
        });
        // A succeeded lifecycle operation whose Page is still at its source.
        const lifecycle = await markedOperation({ count: 1, state: 'succeeded', kind: 'lifecycle' });
        // An operation closed as unproven keeps its marker whatever the Page holds.
        const closed = await markedOperation({ count: 1 });
        await terminalize(crowi, {
          id: closed.begun.operation._id,
          token: closed.begun.token,
          result: { kind: 'failed', failure: { kind: 'conflict', code: 'repair-closed-unproven' }, repairOperationId: hexOf(newId()) },
        });

        const unavailable = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi), { cursor: cursorWith({}) });
        expect(await pages().findOne({ _id: failed.pageIds[0] })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
        expect(unavailable.counts.completed).toBe(1);
        for (const kept of [atSource, atFinal, failedApplied.pageIds[0], lifecycle.pageIds[0], closed.pageIds[0]]) {
          expect((await pages().findOne({ _id: kept }))?.accessPolicyTransition).not.toBeNull();
        }
        expect(
          unavailable.issues
            .filter((issue) => issue.code === 'marker-of-terminal-operation')
            .map((issue) => (issue as { pageId: string }).pageId)
            .sort(),
        ).toEqual([atSource, atFinal, failedApplied.pageIds[0], lifecycle.pageIds[0], closed.pageIds[0]].map(hexOf).sort());

        // With a resolver that can say the final, the applied Page at its final is released; the source one still is not.
        const resolved = await sweepAuthorizationOperations(crowi, dispatcherWith(crowi, {}, recording.ports), { cursor: cursorWith({}) });
        expect(await pages().findOne({ _id: atFinal })).toMatchObject({
          accessPolicyTransition: null,
          accessGeneration: 3,
          effectiveAccessPolicyId: finalPolicy,
        });
        expect(resolved.counts.completed).toBe(1);
        expect((await pages().findOne({ _id: atSource }))?.accessPolicyTransition).not.toBeNull();
        expect((await pages().findOne({ _id: closed.pageIds[0] }))?.accessPolicyTransition).not.toBeNull();
      });

      it('isolates the markers of an operation a repair holds and of a repair itself from the online sweep', async () => {
        const repairId = newId();
        // A pending operation correlated with a repair, its lease long expired.
        const correlated = await markedOperation({ count: 1, expired: true });
        await operations().updateOne(
          { _id: correlated.begun.operation._id },
          { $set: { 'progress.repairOperationId': repairId, 'progress.repairMode': 'maintenance' } },
        );
        // A finished operation a repair held: its never-applied source marker still waits for the maintenance run.
        const finished = await markedOperation({ count: 1, state: 'failed' });
        await operations().updateOne(
          { _id: finished.begun.operation._id },
          { $set: { 'progress.repairOperationId': repairId, 'progress.repairMode': 'maintenance' } },
        );
        const before = await pages()
          .find({ _id: { $in: [...correlated.pageIds, ...finished.pageIds] } })
          .toArray();

        const result = await sweepAuthorizationOperations(
          crowi,
          dispatcherWith(crowi, { 'page-transition': createPageTransitionResumer({ ports: createRecordingPorts().ports }) }),
          { cursor: cursorWith({ operations: { done: false, after: null } }) },
        );
        expect(
          await pages()
            .find({ _id: { $in: [...correlated.pageIds, ...finished.pageIds] } })
            .toArray(),
        ).toEqual(before);
        expect(await operations().findOne({ _id: correlated.begun.operation._id })).toMatchObject({
          state: 'pending',
          progress: { repairOperationId: repairId },
        });
        expect(result.counts.resumed).toBe(0);
        expect(result.issues).toEqual(
          expect.arrayContaining([
            { code: 'marker-of-recovery-required-operation', operationId: hexOf(correlated.begun.operation._id), pageId: hexOf(correlated.pageIds[0]) },
            { code: 'marker-of-terminal-operation', operationId: hexOf(finished.begun.operation._id), pageId: hexOf(finished.pageIds[0]) },
          ]),
        );
      });
    });

    it('reports marker-value-diverged for a pending marker holding neither source nor registered fake resolver final', async () => {
      const recording = createRecordingPorts();
      const { begun, pageIds } = await markedOperation({ count: 1, expired: true });
      const [pageId] = pageIds;
      // The Page carries a pointer that is neither what it started with nor what the resolver says now.
      recording.setPointerFinal(pageId, { effectiveAccessPolicyId: newId(), authorizationPath: '/expected-final' });
      await pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: newId() } });
      // Applying has begun: the marking phase is over, so the operation resumes into the apply phase.
      await operations().updateOne({ _id: begun.operation._id }, { $set: { 'progress.applyStarted': true, 'progress.firstDurableStep': true } });

      const dispatcher = dispatcherWith(crowi, { 'page-transition': createPageTransitionResumer({ ports: recording.ports }) }, recording.ports);
      const result = await sweepAuthorizationOperations(crowi, dispatcher, { cursor: cursorWith({}) });
      expect(result.issues).toEqual([{ code: 'marker-value-diverged', operationId: String(begun.operation._id), pageId: String(pageId) }]);
      expect(await operations().findOne({ _id: begun.operation._id })).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'marker-value-diverged' },
      });
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition).not.toBeNull();
    });

    describe('依存接続後のsweep cursor/count/相関/Revision段と全workspace gate', () => {
      it('keeps the cursor, the counts and the Revision stage of the sweep while a repair-correlated operation sits among ordinary ones', async () => {
        const ordinary = await insertExpiredOperations(3, 'role-write');
        const [correlated] = await insertExpiredOperations(1, 'role-write');
        await operations().updateOne({ _id: correlated._id }, { $set: { 'progress.repairOperationId': newId(), 'progress.repairMode': 'maintenance' } });
        const calls: string[] = [];
        const dispatcher = dispatcherWith(crowi, { 'role-write': finishingResumer(calls) });
        // Small batches: the operations stage walks every batch, the cursor survives, and the other stages keep theirs.
        const result = await sweepAuthorizationOperations(crowi, dispatcher, { batchSize: 2 });
        expect(calls.sort()).toEqual(ordinary.map((op) => String(op._id)).sort());
        expect(result.counts).toMatchObject({ resumed: 3, completed: 3, pending: 1, publishedRevisions: 0 });
        expect(await operations().findOne({ _id: correlated._id })).toMatchObject({ state: 'pending', lease: { token: correlated.lease.token } });
        // The dispatcher refuses the correlated row on every ordinary path, whoever reached it.
        const row = await operations().findOne({ _id: correlated._id });
        expect(await dispatcher.dispatch(row as never, 'any')).toEqual({ kind: 'repair-correlated', operationId: correlated._id });
        // With the Revision stage off it reports done, and the next cursor is the sweep's own versioned shape or null.
        expect(result.nextCursor === null || result.nextCursor.version === 1).toBe(true);
      });
    });

    it('stops before any write when the primary server time cannot be read', async () => {
      await insertExpiredOperations(3, 'role-write');
      const db = mongoose.model('AuthorizationOperation').db.db!;
      jest.spyOn(db, 'command').mockRejectedValue(new Error('primary unavailable'));
      const updateSpy = jest.spyOn(mongoose.model('AuthorizationOperation').collection, 'updateOne');
      await expect(sweepAuthorizationOperations(crowi, dispatcherWith(crowi, { 'role-write': finishingResumer() }))).rejects.toBeInstanceOf(
        AuthorizationModelOperationalError,
      );
      expect(updateSpy).not.toHaveBeenCalled();
      expect(await operations().countDocuments({ state: 'pending' })).toBe(3);
    });
  });

  describe('operation lifecycle across stale replays', () => {
    const stepInput = (userId: Types.ObjectId) =>
      beginInput({ kind: 'membership-change', intent: intentWith({ invalidation: { kind: 'actor', userId: hexOf(userId) } }) });

    afterEach(async () => {
      await clearCollections('userauthorizationstates', 'rolememberships', 'pagelinkclaims');
      await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    });

    it('fails a membership generation stale zero-match and replays the terminal conflict', async () => {
      const user = await makeUser(crowi);
      const [mine, theirs] = [await makeRole(crowi), await makeRole(crowi)];
      const input = stepInput(user._id);
      const begun = created(await beginAuthorizationOperation(crowi, input));
      // Another operation lands first with a different set: exactly one generation on.
      expect(
        (await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [theirs] })).kind,
      ).toBe('accepted');
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      const outcome = await runActorStateStep(handle, {
        userId: user._id,
        expectedGeneration: 0,
        cas: () => compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: begun.operation._id, userId: user._id, expectedGeneration: 0, next: [mine] }),
      });
      expect(outcome).toEqual({ kind: 'foreign-winner', generation: 1 });
      expect(
        await failAuthorizationOperationAfterConflict(crowi, begun.operation._id, begun.token, async () => ({ kind: 'absent' }), {
          code: 'actor-generation-stale',
        }),
      ).toBe('failed');
      // The terminal conflict is what every resend of this request now gets.
      expect(await beginAuthorizationOperation(crowi, input)).toEqual({
        kind: 'replay',
        state: 'failed',
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'actor-generation-stale' } },
      });
    });

    it('marks generation expected plus two as indeterminate after an applied then superseded actor mutation', async () => {
      const user = await makeUser(crowi);
      const [first, second, third] = [await makeRole(crowi), await makeRole(crowi), await makeRole(crowi)];
      const begun = created(await beginAuthorizationOperation(crowi, stepInput(user._id)));
      // The change was applied and superseded, but this operation never recorded its own completion.
      expect((await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [first] })).kind).toBe(
        'accepted',
      );
      expect(
        (await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 1, next: [first, second] })).kind,
      ).toBe('accepted');
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      const outcome = await runActorStateStep(handle, {
        userId: user._id,
        expectedGeneration: 0,
        cas: () =>
          compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: begun.operation._id, userId: user._id, expectedGeneration: 0, next: [first, third] }),
      });
      expect(outcome).toEqual({ kind: 'indeterminate', generation: 2 });
      // Not failed, not succeeded: pending and flagged, so a person decides.
      expect(await operations().findOne({ _id: begun.operation._id })).toMatchObject({ state: 'pending', progress: { recovery: 'required' } });
    });

    it('keeps a noncanonical committed Revision reachable for its own Page while revision staging is off, and writes no stage', async () => {
      const Page = crowi.model('Page');
      const Revision = crowi.model('Revision');
      const author = await makeUser(crowi);
      const path = `/authz-egress-${hexOf(newId())}`;
      const page = await Page.createPage(path, 'one', author, { creation: creationFor(author) });
      const second = await updatePageForTest(await Page.findById(page._id), 'two', author, {});
      const revisionIds = (await Revision.find({ page: page._id }).sort({ createdAt: 1 }).lean()).map((row) => row._id);
      expect(revisionIds).toHaveLength(2);

      // The older revision — not the canonical pointer — is a committed row of this Page, so it stays reachable.
      const evidence = await loadRawPageVersionEvidence(crowi, page._id);
      if (!evidence) throw new Error('setup: the Page must be readable');
      const older = await findReachableRevision(crowi, revisionIds[0], evidence);
      expect(String(older?._id)).toBe(String(revisionIds[0]));
      const batch = await findReachableRevisions(crowi, revisionIds, evidence);
      expect(batch).toHaveLength(2);
      expect(String(second.revision._id ?? second.revision)).toBe(String(revisionIds[1]));
      // With the arm off nothing wrote a stage, though the schema has the path.
      expect(await collectionOf('revisions').countDocuments({ authorizationStage: { $exists: true } })).toBe(0);
      expect(Object.keys(Revision.schema.paths)).toContain('authorizationStage');
      await Page.deleteMany({ path });
      await Revision.deleteMany({ page: page._id });
    });

    it('advances a policy head and actor generation while unrelated Page saves remain active', async () => {
      const Page = crowi.model('Page');
      const author = await makeUser(crowi);
      const member = await makeUser(crowi);
      const role = await makeRole(crowi);
      const head = await publishPolicy(crowi, [binding('user', member._id, 'read')], { kind: 'root' }).catch(async () =>
        (await import('src/models/page-access-policy')).readPolicyByScope(crowi, { kind: 'root' }),
      );
      const created = await Promise.all(
        Array.from({ length: 40 }, (_, i) => Page.createPage(`/authz-active-${i}-${hexOf(newId())}`, 'body', author, { creation: creationFor(author) })),
      );

      // 40 concurrent saves under one root policy while the policy head and an actor generation move.
      const saves = created.map(async (page, i) => updatePageForTest(await Page.findById(page._id), `edited ${i}`, author, {}));
      const before = await readUserAuthorizationState(crowi, member._id);
      const moved = compareAndSetRoleIds(crowi, {
        kind: 'add-only',
        operationId: newId(),
        userId: member._id,
        expectedGeneration: before.generation,
        next: [role],
      });
      const headMoves = (async () => {
        if (!head) return 'no-root';
        const validation = await validatePageAccessBindings(crowi, [binding('user', member._id, 'edit')]);
        if (validation.kind !== 'ok') return 'invalid';
        const revision = hexOf(newId());
        const snapshot = await createConfirmedSnapshot(crowi, {
          policyId: head._id,
          policyRevision: revision as never,
          ownerOperationId: newId(),
          expectedHeadRevision: head.headRevision,
          bindings: validation.bindings,
          scope: { kind: 'root' },
        });
        return snapshot.kind === 'complete' ? swapHead(crowi, head._id, head.headRevision, snapshot.ref) : snapshot.kind;
      })();
      const [saved, actor, published] = await Promise.all([Promise.all(saves), moved, headMoves]);

      // Every save succeeded (no cap, no reader slot), and both authorities moved without waiting for them.
      expect(saved).toHaveLength(40);
      expect(actor.kind).toBe('accepted');
      expect(['ok', 'no-root']).toContain(published);
      const rows = await collectionOf('pages')
        .find({ _id: { $in: created.map((p) => p._id) } })
        .toArray();
      expect(rows).toHaveLength(40);
      for (const row of rows) expect(Object.keys(row).filter((key) => /reader|slot|claim|lease|permit/i.test(key))).toEqual([]);
      await Page.deleteMany({ _id: { $in: created.map((p) => p._id) } });
      await collectionOf('revisions').deleteMany({ page: { $in: created.map((p) => p._id) } });
    });
  });
});

describe('authorization operations — the top page `/` keeps the public legacy grant', () => {
  afterEach(async () => {
    await resetArmsForTest();
    const Page = crowi.model('Page');
    const top = await Page.find({ path: '/' }).lean();
    await Page.deleteMany({ path: '/' });
    await collectionOf('revisions').deleteMany({ page: { $in: top.map((p: { _id: Types.ObjectId }) => p._id) } });
  });

  it('refuses a non-public grant on `/` under the marker arm before any operation exists, and still accepts public', async () => {
    const { runLegacyVisibilityOperation } = await import('./mutation-operations');
    const Page = crowi.model('Page');
    const owner = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    const top = await Page.createPage('/', '# top', owner as never, { creation: creationFor(owner), grant: 1 });
    const operationsBefore = await collectionOf('authorizationoperations').countDocuments({});
    for (const toGrant of [2, 3, 4]) {
      expect(await runLegacyVisibilityOperation(crowi, { pageId: top._id, actorId: owner._id, toGrant })).toEqual({ kind: 'top-page-public-only' });
    }
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(operationsBefore);
    expect(await collectionOf('pages').findOne({ _id: top._id })).toMatchObject({ grant: 1, accessPolicyTransition: null });
    expect((await runLegacyVisibilityOperation(crowi, { pageId: top._id, actorId: owner._id, toGrant: 1 })).kind).toBe('applied');
  });
});

/** The default port from the shipped default set: a publisher nothing has replaced. */
function createDefaultPublisher() {
  return createDefaultAuthorizationPorts().invalidationPublisher;
}

describe('authorization operations — visibility obligations and the Revision stage (RFC-0026 mutation leaf)', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await resetArmsForTest();
  });

  describe('V-1手順5: own markerからHTTP再入/admin sweep、audit:null、port未登録/一時失敗でmarker解放とN+2・最終方針でread可否・completionだけpending、後のport成功でdomain/actor/event再実行ゼロ', () => {
    it('releases the marker at N+2 under the final policy even when the invalidation fails, leaves only completion pending, and never redoes the domain on the later success', async () => {
      const { runLegacyVisibilityOperation, runClaimChangeOperation } = await import('./mutation-operations');
      const { createAdminAuthorizationDispatcher } = await import('./admin-operations');
      const { authorizePageRead } = await import('src/service/page-authorization-read');
      const { snapshotOfEvidence } = await import('src/service/page-authorization');
      const visibility = await import('src/service/page-history/commands/visibility');
      const Page = crowi.model('Page');
      const owner = await makeUser(crowi);
      const claimant = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const recording = createRecordingPorts();
      const page = await Page.createPage(`/authz-v1-step5-${hexOf(newId())}`, '# v1', owner as never, { creation: creationFor(owner), grant: 2 });
      expect((await runClaimChangeOperation(crowi, { pageId: page._id, actorId: claimant._id, action: 'add' }, { ports: recording.ports })).kind).toBe(
        'applied',
      );
      const generation = (await collectionOf('pages').findOne({ _id: page._id }))?.accessGeneration ?? 0;

      // The invalidation fails: the change is applied, the marker released at N+2, and only completion is pending.
      recording.failInvalidations(1);
      const domainWrites = jest.spyOn(visibility, 'changePageVisibility');
      expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports: recording.ports })).kind).toBe(
        'applied',
      );
      const row = await collectionOf('pages').findOne({ _id: page._id });
      expect(row).toMatchObject({ grant: 4, accessPolicyTransition: null, accessGeneration: generation + 2 });
      const operation = await collectionOf('authorizationoperations').findOne({ kind: 'page-transition', command: 'legacy-visibility' }, { sort: { _id: -1 } });
      expect(operation?.state).toBe('pending');
      expect(operation?.intent.audit).toBeNull();
      expect(readOperationProgress(operation as never)).toMatchObject({ domainApplied: true });
      // The final policy decides: the removed claimant can no longer read the Page.
      const evidence = await loadRawPageVersionEvidence(crowi, page._id);
      expect(await authorizePageRead(crowi, snapshotOfEvidence(evidence as never), claimant._id)).not.toBe('allow');
      expect(await authorizePageRead(crowi, snapshotOfEvidence(evidence as never), owner._id)).toBe('allow');
      const writesBefore = domainWrites.mock.calls.length;
      const generationBefore = (await readUserAuthorizationState(crowi, claimant._id)).generation;
      const eventsBefore = await crowi.model('PageHistoryEvent').countDocuments({ page: page._id });

      // The admin sweep with the port working: the obligation completes; nothing of the domain, the actors or the event is redone.
      await expireLease(collectionOf('authorizationoperations') as never, operation?._id as Types.ObjectId);
      const report = await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, recording.ports), { batchSize: 10 });
      expect(report.counts.completed).toBeGreaterThanOrEqual(1);
      expect((await collectionOf('authorizationoperations').findOne({ _id: operation?._id }))?.state).toBe('succeeded');
      expect(domainWrites.mock.calls.length).toBe(writesBefore);
      expect((await readUserAuthorizationState(crowi, claimant._id)).generation).toBe(generationBefore);
      expect(await crowi.model('PageHistoryEvent').countDocuments({ page: page._id })).toBe(eventsBefore);
      expect(recording.publications.length).toBeGreaterThanOrEqual(1);
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ grant: 4, accessGeneration: generation + 2 });
    });
  });

  describe('W-2/W-5 のarm off revisions done、on bounded cursor/再開/canonical publish、他段budget維持', () => {
    it('reports the Revision stage done with the arm off, and with it on walks staged rows in bounded batches, resumes from the cursor and publishes only canonical stages', async () => {
      const { createAdminAuthorizationDispatcher } = await import('./admin-operations');
      const dispatcher = createAdminAuthorizationDispatcher(crowi, createRecordingPorts().ports);
      const revisions = mongoose.connection.collection('revisions');
      // Off: nothing to do, whatever staged rows exist.
      const pageId = newId();
      const staged = Array.from({ length: 3 }, () => newId());
      const orphan = newId();
      await insertRawPage({ _id: pageId, status: 'published', grant: 1, redirectTo: null, revision: staged[2], currentRevision: staged[1] });
      await revisions.insertMany([
        ...staged.map((_id) => ({ _id, page: pageId, path: '/authz-sweep', body: 'b', authorizationStage: { id: newId(), pageId, accessVectorDigest: 'd' } })),
        { _id: orphan, page: pageId, path: '/authz-sweep', body: 'o', authorizationStage: { id: newId(), pageId, accessVectorDigest: 'd' } },
      ]);
      const off = await sweepAuthorizationOperations(crowi, dispatcher, { batchSize: 1 });
      expect(off.counts.publishedRevisions).toBe(0);
      expect(off.nextCursor === null || off.nextCursor.revisions.done).toBe(true);

      // On: one batch at a time, carried in the cursor next to the other stages, publishing only the Page's canonical pointers.
      await enableArmsForTest('revision-staging');
      let cursor: AuthorizationSweepCursorV1 | undefined;
      let published = 0;
      for (let pass = 0; pass < 10; pass++) {
        const result = await sweepAuthorizationOperations(crowi, dispatcher, { batchSize: 1, cursor });
        published += result.counts.publishedRevisions;
        expect(result.counts.publishedRevisions).toBeLessThanOrEqual(1);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      expect(published).toBe(2);
      for (const id of [staged[1], staged[2]]) expect(Object.hasOwn((await revisions.findOne({ _id: id })) ?? {}, 'authorizationStage')).toBe(false);
      // A staged row that is no pointer stays staged: nothing deletes a candidate an active writer may still own.
      for (const id of [staged[0], orphan]) expect(Object.hasOwn((await revisions.findOne({ _id: id })) ?? {}, 'authorizationStage')).toBe(true);
      await revisions.deleteMany({ page: pageId });
    });
  });
  describe('plan operations: progress, receipt and plan context', () => {
    const planContext = () => ({ planId: hexOf(newId()), digest: 'b'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null });
    const receipt = (over: Record<string, unknown> = {}) => ({
      version: 1,
      kind: 'install',
      planId: hexOf(newId()),
      anchorPageId: hexOf(newId()),
      policyId: hexOf(newId()),
      headRevisionBefore: null,
      headRevisionAfter: hexOf(newId()),
      inheritedSource: { policyId: hexOf(newId()), headRevision: hexOf(newId()) },
      repointedStatus: 'complete',
      unavailableReason: null,
      pages: [{ pageId: hexOf(newId()), before: hexOf(newId()) }],
      ...over,
    });

    it('records planValidation, restoreReceipt and restoreGateCheck without turning the first-durable-step latch on', async () => {
      const c = created(await beginAuthorizationOperation(crowi, beginInput()));
      const handle = createOperationHandle(crowi, c.operation, c.token);
      expect(
        await advanceOperationProgress(handle, {
          planValidation: { code: 'passed', at: new Date(), actorGeneration: 2 },
          restoreReceipt: receipt() as never,
          restoreGateCheck: 'passed',
        }),
      ).toBe('recorded');
      const stored = readOperationProgress((await readAuthorizationOperationPrimary(crowi, c.operation._id)) as never);
      expect(stored.firstDurableStep).toBe(false);
      expect(stored).toMatchObject({ planValidation: { code: 'passed', actorGeneration: 2 }, restoreGateCheck: 'passed' });
    });

    it('reads a plan context only in its exact shape, and refuses an unreadable one in the common intent', () => {
      const valid = planContext();
      expect(parsePlanContext(intentWith({ planContext: valid }))).toEqual({ kind: 'ok', value: valid });
      expect(parsePlanContext(intentWith())).toEqual({ kind: 'absent' });
      expect(parsePlanContext(intentWith({ planContext: { ...valid, restoreOfOperationId: hexOf(newId()) } })).kind).toBe('ok');
      for (const bad of [{ ...valid, digest: 'x' }, { ...valid, planId: 'ABC' }, { ...valid, restoreOfOperationId: undefined }, 'plan', null]) {
        expect(parsePlanContext(intentWith({ planContext: bad })).kind).toBe('invalid');
        expect(parseCommonIntent(intentWith({ planContext: bad }))).toEqual({ ok: false, code: 'plan-context-invalid' });
      }
      expect(parseCommonIntent(intentWith({ planContext: valid })).ok).toBe(true);
    });

    it('puts the receipt on the terminal result of a plan operation and leaves a raw operation without one', async () => {
      const complete = async (progress: Record<string, unknown>) => {
        const c = created(await beginAuthorizationOperation(crowi, beginInput({ intent: intentWith({ audit: null }) })));
        const handle = createOperationHandle(crowi, c.operation, c.token);
        await advanceOperationProgress(handle, { invalidation: { accepted: true, attempts: 1 }, ...progress });
        expect(await completeOperationWithReceipt(handle, { kind: 'applied', operationId: hexOf(c.operation._id) })).toBe('succeeded');
        return operations().findOne({ _id: c.operation._id });
      };
      const withReceipt = receipt();
      expect((await complete({ restoreReceipt: withReceipt }))?.result).toMatchObject({ kind: 'applied', restoreReceipt: withReceipt });
      expect(Object.hasOwn((await complete({}))?.result ?? {}, 'restoreReceipt')).toBe(false);
    });

    describe('a repair completing a plan operation', () => {
      const repairedRow = async (intent: Record<string, unknown>, progress: Record<string, unknown>) => {
        const _id = newId();
        const repairOperationId = newId();
        const userId = hexOf(newId());
        await operations().insertOne({
          _id,
          kind: 'page-transition',
          state: 'pending',
          actorKey: hexOf(newId()),
          command: 'pages.access.policy.put',
          idempotencyKey: `repaired-${hexOf(_id)}`,
          requestFingerprint: FINGERPRINT,
          intent: { audit: null, invalidation: { kind: 'actor', userId }, ...intent },
          progress: {
            firstDurableStep: true,
            repairOperationId,
            repairMode: 'maintenance',
            invalidation: { accepted: true, attempts: 1 },
            repairObligationCandidate: {
              version: 1,
              repairOperationId: hexOf(repairOperationId),
              result: { kind: 'applied', operationId: hexOf(_id) },
              audit: null,
              invalidation: { kind: 'actor', userId },
            },
            ...progress,
          },
          lease: { owner: 'repair', until: new Date(Date.now() + 60_000), token: 'tok' },
          result: null,
        });
        const operation = (await readAuthorizationOperationPrimary(crowi, _id)) as NonNullable<Awaited<ReturnType<typeof readAuthorizationOperationPrimary>>>;
        return { _id, handle: createOperationHandle(crowi, operation, 'tok'), repair: { repairOperationId, capability: mintRecoveryMaintenanceCapability() } };
      };

      it('ends with an unavailable (repair-completed) receipt in the result and keeps it out of the candidate', async () => {
        const { _id, handle, repair } = await repairedRow({ planContext: planContext(), mode: 'install' }, { restoreReceipt: receipt() });
        expect(await completeRepairedOperation(handle, repair)).toBe('succeeded');
        const row = await operations().findOne({ _id });
        expect(row?.state).toBe('succeeded');
        expect(row?.result).toMatchObject({
          kind: 'applied',
          restoreReceipt: { kind: 'install', repointedStatus: 'unavailable', unavailableReason: 'repair-completed', pages: [] },
        });
        expect(row?.progress.repairObligationCandidate.result).toEqual({ kind: 'applied', operationId: hexOf(_id) });
      });

      it('still reports an unavailable receipt when the repair took over before any receipt was written', async () => {
        const policyId = hexOf(newId());
        const intent = {
          planContext: planContext(),
          mode: 'replace',
          anchor: { pageId: hexOf(newId()) },
          policy: { policyId, policyRevision: hexOf(newId()), expectedHeadRevision: hexOf(newId()) },
        };
        const { _id, handle, repair } = await repairedRow(intent, {});
        expect(await completeRepairedOperation(handle, repair)).toBe('succeeded');
        expect((await operations().findOne({ _id }))?.result).toMatchObject({
          restoreReceipt: { kind: 'replace', policyId, repointedStatus: 'unavailable', unavailableReason: 'repair-completed', pages: [] },
        });
      });

      it('adds nothing to a raw operation', async () => {
        const { _id, handle, repair } = await repairedRow({}, {});
        expect(await completeRepairedOperation(handle, repair)).toBe('succeeded');
        expect(Object.hasOwn((await operations().findOne({ _id }))?.result ?? {}, 'restoreReceipt')).toBe(false);
      });
    });
  });
});
