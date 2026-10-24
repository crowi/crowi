import type { Types } from 'mongoose';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  type AccessChangePlanDocument,
  attachAccessChangeOperation,
  claimAccessChangeExecution,
  countOpenAccessChangePlans,
  createAccessChangePlan,
  ensureAccessChangePlanIndexes,
  expireAccessChangePlan,
  readAccessChangePlan,
  readAccessChangePlanByCreationKey,
  rejectAccessChangePlan,
  settleAccessChangePlan,
  staleAccessChangePlan,
  storeAccessChangeReview,
} from './access-change-plan';
import { readPrimaryServerTime } from './authorization-operation';

const plans = () => collectionOf('accesschangeplans');
const MINUTE = 60_000;

const makePlan = (over: Partial<AccessChangePlanDocument> = {}): AccessChangePlanDocument => {
  const now = Date.now();
  return {
    version: 1,
    _id: newId(),
    proposerId: newId(),
    credential: { kind: 'web', scopes: [] },
    creationKey: `key-${newId().toHexString()}`,
    requestFingerprint: 'f'.repeat(64),
    command: { kind: 'role.create' },
    expected: { witnessRule: 'any', target: {} },
    before: null,
    after: null,
    diff: { kind: 'role' },
    impact: {},
    risk: {},
    digest: 'd'.repeat(64),
    createdAt: new Date(now),
    expiresAt: new Date(now + 15 * MINUTE),
    restoreOfOperationId: null,
    state: 'proposed',
    latestReview: null,
    execution: null,
    rejection: null,
    staleReason: null,
    ...over,
  };
};

const stored = async (id: Types.ObjectId) => plans().findOne({ _id: id });

describe('access-change-plan model', () => {
  afterEach(async () => {
    await clearCollections('accesschangeplans');
  });

  it('passes the index bootstrap and keeps execution.operationId unique only once attached', async () => {
    await ensureAccessChangePlanIndexes(crowi);
    const indexes = await plans().indexes();
    const partial = indexes.find((i) => i.key && 'execution.operationId' in (i.key as object));
    expect(partial).toMatchObject({ unique: true, partialFilterExpression: { 'execution.operationId': { $type: 'objectId' } } });
    expect(partial?.sparse).toBeUndefined();

    // Two executing plans with no operationId attached yet coexist.
    const a = makePlan({ state: 'executing', execution: { executionId: newId() } });
    const b = makePlan({ state: 'executing', execution: { executionId: newId() } });
    await plans().insertMany([a, b] as never);
    const operationId = newId();
    expect(await attachAccessChangeOperation(crowi, { planId: a._id, executionId: a.execution!.executionId, operationId })).toBe(true);
    await expect(attachAccessChangeOperation(crowi, { planId: b._id, executionId: b.execution!.executionId, operationId })).rejects.toThrow();
  });

  it('inserts once per { proposerId, creationKey } and reads back by id and by key', async () => {
    const plan = makePlan();
    expect(await createAccessChangePlan(crowi, plan)).toBe('created');
    expect(await createAccessChangePlan(crowi, makePlan({ proposerId: plan.proposerId, creationKey: plan.creationKey }))).toBe('duplicate-key');
    expect((await readAccessChangePlan(crowi, plan._id))?.digest).toBe(plan.digest);
    expect((await readAccessChangePlanByCreationKey(crowi, { proposerId: plan.proposerId, creationKey: plan.creationKey }))?._id.equals(plan._id)).toBe(true);
    expect(await readAccessChangePlanByCreationKey(crowi, { proposerId: newId(), creationKey: plan.creationKey })).toBeNull();
    await expect(createAccessChangePlan(crowi, makePlan({ state: 'completed' }))).rejects.toThrow();
  });

  it('expires and counts on the primary clock: rule E expiry is a CAS and expired rows leave the open count', async () => {
    const now = await readPrimaryServerTime(crowi);
    const proposerId = newId();
    const live = makePlan({ proposerId, expiresAt: new Date(now.getTime() + MINUTE) });
    const dead = makePlan({ proposerId, expiresAt: new Date(now.getTime() - MINUTE) });
    await plans().insertMany([live, dead] as never);
    expect(await countOpenAccessChangePlans(crowi, proposerId, now)).toBe(1);
    expect(await expireAccessChangePlan(crowi, { planId: live._id, now })).toBe(false);
    expect(await expireAccessChangePlan(crowi, { planId: dead._id, now })).toBe(true);
    expect((await stored(dead._id))?.state).toBe('expired');
    expect(await expireAccessChangePlan(crowi, { planId: dead._id, now })).toBe(false);
    expect((await stored(live._id))?.state).toBe('proposed');
  });

  it('counts at most 21 open plans', async () => {
    const proposerId = newId();
    const now = await readPrimaryServerTime(crowi);
    await plans().insertMany(Array.from({ length: 25 }, () => makePlan({ proposerId, expiresAt: new Date(now.getTime() + MINUTE) })) as never);
    expect(await countOpenAccessChangePlans(crowi, proposerId, now)).toBe(21);
  });

  it('stale / review / reject need state=proposed, the digest and an unexpired plan, and write only their own fields', async () => {
    const now = await readPrimaryServerTime(crowi);
    const reviewId = newId();
    const approverId = newId();
    const review = { reviewId, approverId, reviewDigest: 'r'.repeat(64), validUntil: new Date(now.getTime() + MINUTE) };
    const plan = makePlan({ expiresAt: new Date(now.getTime() + MINUTE) });
    await plans().insertOne(plan as never);

    expect(await staleAccessChangePlan(crowi, { planId: plan._id, digest: 'x'.repeat(64), reason: 'evidence-changed', now })).toBe(false);
    expect(await storeAccessChangeReview(crowi, { planId: plan._id, digest: 'x'.repeat(64), review, now })).toBe(false);
    expect(await rejectAccessChangePlan(crowi, { planId: plan._id, digest: 'x'.repeat(64), rejection: { actorId: approverId, at: now }, now })).toBe(false);
    expect((await stored(plan._id))?.latestReview).toBeNull();

    expect(await storeAccessChangeReview(crowi, { planId: plan._id, digest: plan.digest, review, now })).toBe(true);
    expect((await stored(plan._id))?.latestReview).toMatchObject({ reviewDigest: review.reviewDigest });
    expect(await staleAccessChangePlan(crowi, { planId: plan._id, digest: plan.digest, reason: 'no-actionable-manager', now })).toBe(true);
    expect(await stored(plan._id)).toMatchObject({ state: 'stale', staleReason: 'no-actionable-manager' });
    expect(await rejectAccessChangePlan(crowi, { planId: plan._id, digest: plan.digest, rejection: { actorId: approverId, at: now }, now })).toBe(false);

    const expired = makePlan({ expiresAt: new Date(now.getTime() - MINUTE) });
    await plans().insertOne(expired as never);
    expect(await rejectAccessChangePlan(crowi, { planId: expired._id, digest: expired.digest, rejection: { actorId: approverId, at: now }, now })).toBe(false);
    expect(await staleAccessChangePlan(crowi, { planId: expired._id, digest: expired.digest, reason: 'evidence-changed', now })).toBe(false);

    const rejectable = makePlan({ expiresAt: new Date(now.getTime() + MINUTE) });
    await plans().insertOne(rejectable as never);
    expect(await rejectAccessChangePlan(crowi, { planId: rejectable._id, digest: rejectable.digest, rejection: { actorId: approverId, at: now }, now })).toBe(
      true,
    );
    expect(await stored(rejectable._id)).toMatchObject({ state: 'rejected', rejection: { actorId: approverId } });
  });

  it('claims execution only for the stored review and leaves operationId absent', async () => {
    const now = await readPrimaryServerTime(crowi);
    const reviewId = newId();
    const approverId = newId();
    const review = { reviewId, approverId, reviewDigest: 'r'.repeat(64), validUntil: new Date(now.getTime() + MINUTE) };
    const plan = makePlan({ expiresAt: new Date(now.getTime() + MINUTE), latestReview: review });
    await plans().insertOne(plan as never);
    const base = { planId: plan._id, digest: plan.digest, reviewId, approverId, reviewDigest: review.reviewDigest, now, execution: { executionId: newId() } };

    expect(await claimAccessChangeExecution(crowi, { ...base, reviewId: newId() })).toBe(false);
    expect(await claimAccessChangeExecution(crowi, { ...base, approverId: newId() })).toBe(false);
    expect(await claimAccessChangeExecution(crowi, { ...base, reviewDigest: 'z'.repeat(64) })).toBe(false);
    expect(await claimAccessChangeExecution(crowi, { ...base, now: new Date(now.getTime() + 2 * MINUTE) })).toBe(false);
    await expect(claimAccessChangeExecution(crowi, { ...base, execution: { executionId: newId(), operationId: newId() } })).rejects.toThrow();
    expect((await stored(plan._id))?.state).toBe('proposed');

    expect(await claimAccessChangeExecution(crowi, base)).toBe(true);
    const row = await stored(plan._id);
    expect(row?.state).toBe('executing');
    expect(row?.execution).toEqual({ executionId: base.execution.executionId });
    expect('operationId' in (row?.execution ?? {})).toBe(false);
    expect(await claimAccessChangeExecution(crowi, base)).toBe(false);
  });

  it('attaches an operation once and only re-attaches the same one', async () => {
    const plan = makePlan({ state: 'executing', execution: { executionId: newId() } });
    const executionId = plan.execution!.executionId;
    await plans().insertOne(plan as never);
    const operationId = newId();
    expect(await attachAccessChangeOperation(crowi, { planId: plan._id, executionId: newId(), operationId })).toBe(false);
    expect(await attachAccessChangeOperation(crowi, { planId: plan._id, executionId, operationId })).toBe(true);
    expect(await attachAccessChangeOperation(crowi, { planId: plan._id, executionId, operationId })).toBe(true);
    expect(await attachAccessChangeOperation(crowi, { planId: plan._id, executionId, operationId: newId() })).toBe(false);
    const proposed = makePlan();
    await plans().insertOne(proposed as never);
    expect(await attachAccessChangeOperation(crowi, { planId: proposed._id, executionId, operationId })).toBe(false);
  });

  it('settles only an executing plan of that execution; an admission failure needs failed and no attached operation', async () => {
    const executing = makePlan({ state: 'executing', execution: { executionId: newId() } });
    const executionId = executing.execution!.executionId;
    await plans().insertOne(executing as never);
    expect(await settleAccessChangePlan(crowi, { planId: executing._id, executionId: newId(), state: 'completed' })).toBe(false);
    await expect(
      settleAccessChangePlan(crowi, {
        planId: executing._id,
        executionId,
        state: 'completed',
        admissionFailure: { failureCode: 'command-rejected', operationFailureCode: 'x' },
      }),
    ).rejects.toThrow();
    expect(
      await settleAccessChangePlan(crowi, {
        planId: executing._id,
        executionId,
        state: 'failed',
        admissionFailure: { failureCode: 'command-rejected', operationFailureCode: 'role-name-taken' },
      }),
    ).toBe(true);
    expect(await stored(executing._id)).toMatchObject({
      state: 'failed',
      execution: { admissionFailure: { failureCode: 'command-rejected', operationFailureCode: 'role-name-taken' } },
    });
    expect(await settleAccessChangePlan(crowi, { planId: executing._id, executionId, state: 'completed' })).toBe(false);

    const attached = makePlan({ state: 'executing', execution: { executionId: newId(), operationId: newId() } });
    await plans().insertOne(attached as never);
    expect(
      await settleAccessChangePlan(crowi, {
        planId: attached._id,
        executionId: attached.execution!.executionId,
        state: 'failed',
        admissionFailure: { failureCode: 'recovery-closed', operationFailureCode: 'x' },
      }),
    ).toBe(false);
    expect(await settleAccessChangePlan(crowi, { planId: attached._id, executionId: attached.execution!.executionId, state: 'completed' })).toBe(true);
    expect((await stored(attached._id))?.state).toBe('completed');
  });
});
