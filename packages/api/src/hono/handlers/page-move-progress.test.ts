/**
 * A move that outlives the response budget: a Web session that sent `Prefer: respond-async` is answered 202, the move
 * runs on, and the same body under the same key answers what it ended with. Everything else is answered as before.
 */
import type { SearchDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModel from 'src/models/pointer-operation-gate';
import * as operationsModule from 'src/service/page-access/authorization-operations';
import * as userHomeAccess from 'src/service/page-access/user-home-access';
import { binding, clearCollections, collectionOf, newId, pageUnder, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { createRecordingPorts } from 'src/test/authorization-operation-fixtures';
import { armOff, armOn, confirmationOf, hierarchyKey, planFor, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { registerPageRoutes } from './page';

type Body = Record<string, any>;
type Call = { status: number; body: Body; replayed: string | null };
type Actor = { _id: Types.ObjectId; token: string; username: string };

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');

let impatient: ReturnType<typeof createHonoApp>;
// A budget no test machine exceeds, for the answers that must arrive in time.
let patient: ReturnType<typeof createHonoApp>;
let root: PolicySnapshotHead;
let alice: Actor;

const appWithBudget = (responseBudgetMs: number) => {
  const app = createHonoApp();
  app.use('/pages/*', createJwtAuth(crowi));
  // A move uses none of the read and relation services.
  registerPageRoutes(app, crowi, {} as never, {} as never, { responseBudgetMs });
  return app;
};

async function makeActor(tag: string): Promise<Actor> {
  const username = `mv${tag}${randomTag()}`;
  const created = await createTestUser({ name: username, username, email: `${username}@example.com` });
  return { _id: created.user._id as Types.ObjectId, token: created.accessToken, username };
}

const post = async (
  app: ReturnType<typeof createHonoApp>,
  actor: Actor | string,
  path: string,
  body: Body,
  options: { key?: string; prefer?: boolean } = {},
): Promise<Call> => {
  const headers = authHeaders(typeof actor === 'string' ? actor : actor.token);
  headers['idempotency-key'] = options.key ?? hierarchyKey();
  if (options.prefer !== false) headers.Prefer = 'respond-async';
  const res = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Body, replayed: res.headers.get('Idempotency-Replayed') };
};

/** The body the Web sends: the request with the confirmation its preview asks for. */
async function renameBody(actor: Actor, pageId: Types.ObjectId, newPath: string): Promise<Body> {
  const plan = await planFor({
    command: 'rename',
    actor,
    pageId,
    oldPath: null,
    newPath,
    includeDescendants: false,
    createRedirect: true,
    strategy: null,
  });
  return { page_id: String(pageId), new_path: newPath, include_descendants: false, create_redirect: true, ...confirmationOf(plan) };
}

async function subtreeBody(actor: Actor, oldPath: string, newPath: string): Promise<Body> {
  const plan = await planFor({
    command: 'subtree-rename',
    actor,
    pageId: null,
    oldPath,
    newPath,
    includeDescendants: true,
    createRedirect: true,
    strategy: null,
  });
  return { old_path: oldPath, new_path: newPath, create_redirect: true, ...confirmationOf(plan) };
}

/** A search driver whose writes wait until opened, so a move stays unfinished as long as a test needs. */
function gatedSearch() {
  const state = { calls: 0 };
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const write = async () => {
    state.calls += 1;
    await opened;
  };
  return { driver: { index: write, remove: write } as unknown as SearchDriver, state, open: () => open() };
}

async function withDriver<T>(driver: SearchDriver, run: () => Promise<T>): Promise<T> {
  if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    return await run();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
}

async function until(done: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition not reached');
}

const operationOf = async (key: string) => (await operations().findOne({ idempotencyKey: key })) as Body;
const finished = (key: string) => until(async () => (await operationOf(key)).state !== 'pending');
const pathOf = async (pageId: Types.ObjectId) => ((await pages().findOne({ _id: pageId })) as Body).path;
const plain = (path: string, actor: Actor = alice) => readyPage(path, actor, { head: root });

beforeAll(async () => {
  impatient = appWithBudget(30);
  patient = appWithBudget(60_000);
  root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  alice = await makeActor('alice');
});

beforeEach(async () => {
  jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockReturnValue(createRecordingPorts().ports);
  await armOn('model');
});

afterEach(async () => {
  jest.restoreAllMocks();
  await crowi.drainSideEffects();
  await armOff();
  await clearCollections('pages', 'revisions', 'authorizationoperations', 'pagehistoryoperations', 'pagehistoryevents');
  await collectionOf('pointeroperationgates' as never).deleteMany({});
  await resetNonRootPolicies();
});

describe('page move progress', () => {
  describe('a move that outlives the response budget', () => {
    it('answers a rename 202, finishes it, and answers the resend with the moved Page', async () => {
      const prefix = `/mv-${randomTag()}`;
      const page = await plain(prefix);
      const body = await renameBody(alice, page._id as Types.ObjectId, `${prefix}-to`);
      const key = hierarchyKey();
      const search = gatedSearch();
      await withDriver(search.driver, async () => {
        const first = await post(impatient, alice, '/pages/rename', body, { key });
        expect(first).toMatchObject({ status: 202, body: { outcome: 'pending', operationId: expect.any(String) } });
        expect(first.body.operationId).toBe(String((await operationOf(key))._id));
        // Sent again while it runs: the same pending answer, never a second move.
        await until(() => search.state.calls > 0);
        expect(await post(patient, alice, '/pages/rename', body, { key })).toMatchObject({ status: 202, body: { operationId: first.body.operationId } });
        search.open();
        await finished(key);
      });
      expect(await pathOf(page._id as Types.ObjectId)).toBe(`${prefix}-to`);
      expect(await post(patient, alice, '/pages/rename', body, { key })).toMatchObject({
        status: 200,
        replayed: 'true',
        body: { renamed_count: 1, page: { path: `${prefix}-to` } },
      });
    });

    it('answers a folder move 202, finishes it, and answers the resend with the number moved', async () => {
      const prefix = `/mv-${randomTag()}`;
      await plain(`${prefix}/a`);
      await plain(`${prefix}/b`);
      const body = await subtreeBody(alice, prefix, `${prefix}-to`);
      const key = hierarchyKey();
      const search = gatedSearch();
      await withDriver(search.driver, async () => {
        const first = await post(impatient, alice, '/pages/rename-subtree', body, { key });
        expect(first).toMatchObject({ status: 202, body: { outcome: 'pending', operationId: expect.any(String) } });
        search.open();
        await finished(key);
      });
      expect(await pages().countDocuments({ path: { $in: [`${prefix}-to/a`, `${prefix}-to/b`] }, redirectTo: null })).toBe(2);
      expect(await post(patient, alice, '/pages/rename-subtree', body, { key })).toMatchObject({ status: 200, replayed: 'true', body: { renamed_count: 2 } });
    });

    it('answers the usual body when the move ends in time', async () => {
      const prefix = `/mv-${randomTag()}`;
      const page = await plain(prefix);
      const moved = await post(patient, alice, '/pages/rename', await renameBody(alice, page._id as Types.ObjectId, `${prefix}-to`));
      expect(moved).toMatchObject({ status: 200, replayed: null, body: { renamed_count: 1, page: { path: `${prefix}-to` } } });
    });

    it.each([
      ['without the header', false],
      ['from a token', true],
    ])('waits for the end %s', async (_name, asToken) => {
      const prefix = `/mv-${randomTag()}`;
      const page = await plain(prefix);
      const body = await renameBody(alice, page._id as Types.ObjectId, `${prefix}-to`);
      const caller = asToken
        ? createJwtUtil(crowi).signOauthAccessToken({ user: { _id: alice._id } as never, scopes: ['read', 'pages:write'] as never, clientId: 'crowi-cli' })
        : alice;
      const search = gatedSearch();
      await withDriver(search.driver, async () => {
        const answer = post(impatient, caller, '/pages/rename', body, { prefer: asToken });
        await until(() => search.state.calls > 0);
        await new Promise((resolve) => setTimeout(resolve, 80));
        search.open();
        expect(await answer).toMatchObject({ status: 200, body: { renamed_count: 1 } });
      });
    });
  });

  describe('a refusal before the move is accepted', () => {
    it('is answered the same with and without the header', async () => {
      const prefix = `/mv-${randomTag()}`;
      const page = await plain(prefix);
      await plain(`${prefix}-taken`);
      const bob = await makeActor('bob');
      const anchorId = newId();
      const readOnly = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], {
        kind: 'page',
        anchorPageId: anchorId,
      });
      await pageUnder(readOnly, { _id: anchorId, path: `${prefix}-ro` });
      const good = await renameBody(alice, page._id as Types.ObjectId, `${prefix}-to`);
      const cases: [Actor, Body][] = [
        [alice, { ...good, previewToken: undefined, scopeConfirmationDigest: undefined }],
        [alice, { ...good, new_path: `${prefix}-other` }],
        [alice, { ...good, new_path: `${prefix}-taken` }],
        [bob, { ...good, page_id: String(anchorId) }],
      ];
      for (const [actor, body] of cases) {
        const plainAnswer = await post(impatient, actor, '/pages/rename', body, { prefer: false });
        const asyncAnswer = await post(impatient, actor, '/pages/rename', body);
        expect(plainAnswer.status).toBeGreaterThanOrEqual(400);
        expect(asyncAnswer).toEqual(plainAnswer);
      }
      expect(await operations().countDocuments({})).toBe(0);
    });
  });

  describe('a resend after the move ended', () => {
    /** Hold the move at the gate and put a Page where it would move one: the recheck under the gate refuses it. */
    async function refusedUnderTheGate(prefer: boolean) {
      const prefix = `/mv-${randomTag()}`;
      await plain(`${prefix}/a`);
      const body = await subtreeBody(alice, prefix, `${prefix}-to`);
      const key = hierarchyKey();
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reached = false;
      const acquire = gateModel.acquirePointerOperationGate;
      jest.spyOn(gateModel, 'acquirePointerOperationGate').mockImplementationOnce(async (...args) => {
        reached = true;
        await released;
        return acquire(...args);
      });
      const answer = post(prefer ? impatient : patient, alice, '/pages/rename-subtree', body, { key, prefer });
      await until(() => reached);
      await plain(`${prefix}-to/a`);
      if (prefer) expect((await answer).status).toBe(202);
      release();
      await finished(key);
      const first = prefer ? null : await answer;
      return { key, body, first };
    }

    it('gives the status and code the move would have answered had the caller waited', async () => {
      const waited = await refusedUnderTheGate(false);
      expect((waited.first as Call).status).toBe(409);
      const followed = await refusedUnderTheGate(true);
      expect((await operationOf(followed.key)).state).toBe('failed');
      const resent = await post(patient, alice, '/pages/rename-subtree', followed.body, { key: followed.key });
      expect([resent.status, resent.body.error?.code]).toEqual([(waited.first as Call).status, (waited.first as Call).body.error?.code]);
    });

    it("gives the owner of a user page its access when the first run did not, on a successful move's resend", async () => {
      const prefix = `/mv-${randomTag()}`;
      const page = await plain(prefix);
      const body = await renameBody(alice, page._id as Types.ObjectId, `/user/${alice.username}/moved`);
      const key = hierarchyKey();
      const ensure = jest.spyOn(userHomeAccess, 'ensureUserHomeAccessQuietly').mockResolvedValue({ state: 'done' } as never);
      expect((await post(patient, alice, '/pages/rename', body, { key })).status).toBe(200);
      ensure.mockClear();
      expect((await post(patient, alice, '/pages/rename', body, { key })).status).toBe(200);
      expect(ensure).toHaveBeenCalledWith(crowi, alice.username);
    });
  });
});
