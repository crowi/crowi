import type { Types } from 'mongoose';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import * as policyModule from 'src/models/page-access-policy';
import * as roleModule from 'src/models/role';
import * as stateModule from 'src/models/user-authorization-state';
import {
  binding,
  captureReadBarrier,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  pageUnder,
  type QueryRecord,
  type ReadBarrier,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { resolveModelAccessContext, setRequestAuthorityForTests } from './page-authorization-evaluator';

/** The independent reads of one authorization pass start together, and the passes stay in order: RFC-0026 gather / verify / final Page read. */

const STAGE_ONE_MODELS = ['User', 'Role', 'UserAuthorizationState', 'Page'];
const isActiveRoleRead = (r: QueryRecord) => r.model === 'Role' && '_id' in r.filter;
const isPathRead = (r: QueryRecord) => r.model === 'Page' && 'path' in r.filter;
const startsOf = (barrier: ReadBarrier) => barrier.events.filter((e) => e.phase === 'start').map((e) => e.record);

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached in 3s');
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('model evaluator gather: parallel reads', () => {
  let actor: { _id: Types.ObjectId };
  let role: Types.ObjectId;
  const resolve = (ids: Types.ObjectId[], who = actor) => resolveModelAccessContext(crowi, who._id, { kind: 'page', pageIds: ids });
  const policyFor = () => publishPolicy(crowi, [binding('role', role, 'read')]);

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    actor = await makeUser(crowi);
    role = await makeRole(crowi);
    await joinRole(crowi, role, actor._id);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships', 'pagelinkclaims');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  describe('dependency groups', () => {
    it('starts the User, everyone, state and Page reads together and nothing else until they finish', async () => {
      const page = await pageUnder(await policyFor());
      const barrier = captureReadBarrier((r) => STAGE_ONE_MODELS.includes(r.model), 4);
      try {
        const resolved = resolve([page]);
        await barrier.entered;
        expect(
          startsOf(barrier)
            .map((r) => r.model)
            .sort(),
        ).toEqual([...STAGE_ONE_MODELS].sort());
        barrier.release();
        expect((await resolved).kind).toBe('ok');
        expect(barrier.maxPending).toBeLessThanOrEqual(4);
      } finally {
        await barrier.restore();
      }
    });

    it('reads the Roles, the redirect target and the Page policy together, and the target policy without waiting for the Page policy', async () => {
      const own = await policyFor();
      const targetPolicy = await policyFor();
      const targetPath = `/redirect-target/${hexOf(actor._id)}`;
      await pageUnder(targetPolicy, { path: targetPath });
      const stub = await pageUnder(own, { redirectTo: targetPath });
      const isOwnPolicy = (r: QueryRecord) => r.model === 'PageAccessPolicy' && hexOf(r.filter._id as Types.ObjectId) === hexOf(own._id);
      const isTargetPolicy = (r: QueryRecord) => r.model === 'PageAccessPolicy' && hexOf(r.filter._id as Types.ObjectId) === hexOf(targetPolicy._id);

      const barrier = captureReadBarrier((r) => isActiveRoleRead(r) || isOwnPolicy(r), 2);
      try {
        const resolved = resolve([stub]);
        await barrier.entered;
        // The Page policy and the Roles are held; the redirect read and the target policy still run.
        await until(() => startsOf(barrier).some(isTargetPolicy));
        expect(startsOf(barrier).some(isPathRead)).toBe(true);
        expect(barrier.events.some((e) => e.phase === 'end' && isOwnPolicy(e.record))).toBe(false);
        expect(barrier.maxPending).toBeLessThanOrEqual(4);
        barrier.release();
        expect((await resolved).kind).toBe('ok');
      } finally {
        await barrier.restore();
      }
    });

    it('reads a policy shared by a stub and its target once per pass', async () => {
      const shared = await policyFor();
      const targetPath = `/redirect-target/${hexOf(shared._id)}`;
      await pageUnder(shared, { path: targetPath });
      const stub = await pageUnder(shared, { redirectTo: targetPath });
      const barrier = captureReadBarrier(() => false, 0);
      try {
        expect((await resolve([stub])).kind).toBe('ok');
        expect(startsOf(barrier).filter((r) => r.model === 'PageAccessPolicy')).toHaveLength(2);
      } finally {
        await barrier.restore();
      }
    });

    it('reads the policies of several Pages one at a time', async () => {
      const first = await pageUnder(await policyFor());
      const second = await pageUnder(await policyFor());
      const barrier = captureReadBarrier((r) => r.model === 'PageAccessPolicy', 1);
      try {
        const resolved = resolve([first, second]);
        await barrier.entered;
        // Roles and the redirect read finished; the second policy must not have been started behind the held first.
        await until(() => barrier.events.some((e) => e.phase === 'end' && isActiveRoleRead(e.record)));
        await new Promise((r) => setImmediate(r));
        expect(startsOf(barrier).filter((r) => r.model === 'PageAccessPolicy')).toHaveLength(1);
        barrier.release();
        expect((await resolved).kind).toBe('ok');
        expect(barrier.maxPending).toBeLessThanOrEqual(4);
      } finally {
        await barrier.restore();
      }
    });
  });

  describe('pass order', () => {
    it('starts the verification pass and the final Page read only after the previous step finished', async () => {
      const page = await pageUnder(await policyFor());
      const barrier = captureReadBarrier(() => false, 0);
      try {
        expect((await resolve([page])).kind).toBe('ok');
        const pendingBefore = (index: number) => barrier.events.slice(0, index).reduce((n, e) => n + (e.phase === 'start' ? 1 : -1), 0);
        const userStarts = barrier.events.flatMap((e, i) => (e.phase === 'start' && e.record.model === 'User' ? [i] : []));
        const pageStarts = barrier.events.flatMap((e, i) => (e.phase === 'start' && e.record.model === 'Page' ? [i] : []));
        expect(userStarts).toHaveLength(2);
        expect(pageStarts).toHaveLength(3);
        expect(pendingBefore(userStarts[1])).toBe(0);
        expect(pendingBefore(pageStarts[2])).toBe(0);
        expect(barrier.events.at(-1)?.record.model).toBe('Page');
      } finally {
        await barrier.restore();
      }
    });

    it('settles to the same snapshot whichever read of the first stage finishes last', async () => {
      const page = await pageUnder(await policyFor());
      const stateDone = deferred();
      const realState = stateModule.readUserAuthorizationState;
      const realEveryone = roleModule.readEveryoneRole;
      let first = true;
      jest.spyOn(roleModule, 'readEveryoneRole').mockImplementation(async (c) => {
        if (first) {
          first = false;
          await stateDone.promise;
        }
        return realEveryone(c);
      });
      jest.spyOn(stateModule, 'readUserAuthorizationState').mockImplementation(async (c, id) => {
        const result = await realState(c, id);
        stateDone.resolve();
        return result;
      });
      expect((await resolve([page])).kind).toBe('ok');
    });
  });

  describe('failures', () => {
    class EveryoneFailure extends Error {}
    class StateFailure extends Error {}
    class RoleFailure extends Error {}

    it('reports the first failure in declaration order, not the first to arrive', async () => {
      const page = await pageUnder(await policyFor());
      const everyone = deferred<never>();
      jest.spyOn(roleModule, 'readEveryoneRole').mockImplementation(() => everyone.promise);
      const failure = new EveryoneFailure();
      jest.spyOn(stateModule, 'readUserAuthorizationState').mockImplementation(async () => {
        queueMicrotask(() => everyone.reject(failure));
        throw new StateFailure();
      });
      await expect(resolve([page])).rejects.toBe(failure);
    });

    it('lets an ACTIVE user read failure win over every other failure', async () => {
      const page = await pageUnder(await policyFor());
      const injected = new Error('user read failed');
      const failing = failQueriesOf('User', injected);
      jest.spyOn(roleModule, 'readEveryoneRole').mockRejectedValue(new EveryoneFailure());
      try {
        const thrown = await resolve([page]).catch((e: unknown) => e);
        expect(thrown).toBeInstanceOf(AuthorizationModelOperationalError);
        expect((thrown as AuthorizationModelOperationalError).module).toBe('user');
      } finally {
        failing.restore();
      }
    });

    it('denies an inactive actor even when another first-stage read failed, and starts no later read', async () => {
      const page = await pageUnder(await policyFor());
      const inactive = await makeUser(crowi, { status: 3 });
      jest.spyOn(roleModule, 'readEveryoneRole').mockRejectedValue(new EveryoneFailure());
      const roles = jest.spyOn(roleModule, 'readAllActiveRoles');
      const policies = jest.spyOn(policyModule, 'readCurrentPolicy');
      expect(await resolve([page], inactive)).toEqual({ kind: 'denied', reason: 'actor-unavailable' });
      expect(roles).not.toHaveBeenCalled();
      expect(policies).not.toHaveBeenCalled();
    });

    it('waits for the other second-stage reads to settle before rethrowing a Role failure', async () => {
      const page = await pageUnder(await policyFor());
      const policy = deferred<Awaited<ReturnType<typeof policyModule.readCurrentPolicy>>>();
      const realPolicy = policyModule.readCurrentPolicy;
      let started = false;
      jest.spyOn(policyModule, 'readCurrentPolicy').mockImplementation((c, id) => {
        started = true;
        return policy.promise.then(() => realPolicy(c, id));
      });
      const failure = new RoleFailure();
      jest.spyOn(roleModule, 'readAllActiveRoles').mockRejectedValue(failure);
      let settled = false;
      const result = resolve([page]).then(
        () => {
          settled = true;
        },
        (e: unknown) => {
          settled = true;
          return e;
        },
      );
      await until(() => started);
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      expect(settled).toBe(false);
      policy.resolve(undefined as never);
      expect(await result).toBe(failure);
    });
  });
});
